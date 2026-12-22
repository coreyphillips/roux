import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
	cpSync,
	existsSync,
	linkSync,
	mkdirSync,
	renameSync,
	symlinkSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	BitcoinCoreChain,
	BitcoinCoreRpcError
} from '../../src/swaps/bitcoin-core-chain';
import type { Core } from '../../src/direct-funding/lnd-chain';
import {
	initializeLndRegtestHistory,
	recoverLndRegtestHistory,
	ILndRegtestScanPending,
	ILndRegtestHistorySource,
	requestSharedLndRegtestBlock,
	reviewLndRegtestBlockTransfer
} from '../../src/lnd';

const tip = 'aa'.repeat(32);
const block = { hash: 'cc'.repeat(32), height: 108 };
const scan: ILndRegtestScanPending = {
	state: 'scanning',
	phase: 'blocks',
	height: 500,
	tip,
	cursorHeight: 107,
	restarted: false,
	missingBlock: block
};
function peer(id: number): {
	id: number;
	version: number;
	addr: string;
	transport_protocol_type: string;
	session_id: string;
	inflight: number[];
} {
	return {
		id,
		version: 70016,
		addr: '127.0.0.1:' + (12000 + id),
		transport_protocol_type: 'v2',
		session_id: (id ? '77' : '88').repeat(32),
		inflight: []
	};
}

class LocalCore {
	peers = [peer(0), peer(4)];
	blockHash = block.hash;
	requests: unknown[][] = [];
	local = false;
	best = tip;
	trigger?: () => void;
	failure?: Error;
	withRpcConnection<T>(run: (client: Core) => Promise<T>): Promise<T> {
		return run(this);
	}
	async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
		switch (method) {
			case 'getblockchaininfo':
				return {
					chain: 'regtest',
					blocks: 500,
					bestblockhash: this.best,
					pruned: true,
					initialblockdownload: false
				} as T;
			case 'getblockhash':
				return this.blockHash as T;
			case 'getbestblockhash':
				return this.best as T;
			case 'getpeerinfo':
				this.trigger?.();
				return this.peers as T;
			case 'getblock':
				if (!this.local)
					throw new BitcoinCoreRpcError(
						method,
						-1,
						'Block not available (pruned data)'
					);
				return block as T;
			case 'getblockfrompeer':
				this.requests.push(params);
				if (this.failure) throw this.failure;
				return {} as T;
			default:
				throw new Error('Unexpected RPC ' + method);
		}
	}
}

describe('Shared stock LND history requests', () => {
	let root: string;
	let directory: string;
	let initial: Buffer;
	let core: LocalCore;
	let first: ILndRegtestHistorySource;
	let backup: ILndRegtestHistorySource;
	const inspect = (): ReturnType<typeof reviewLndRegtestBlockTransfer> =>
		reviewLndRegtestBlockTransfer(core, scan, directory);
	const ask = (
		selected: ILndRegtestHistorySource,
		prior: string | null = null
	): ReturnType<typeof requestSharedLndRegtestBlock> =>
		requestSharedLndRegtestBlock(core, scan, directory, selected, prior, 5);

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), 'roux-shared-block-'));
		directory = join(root, 'requests');
		initializeLndRegtestHistory(directory);
		initial = readFileSync(join(directory, 'requests.json'));
		core = new LocalCore();
		const review = await inspect();
		assert(
			review.state === 'missing' &&
				!review.inFlight &&
				review.previousAttempt === null
		);
		[first, backup] = review.sources;
		assert.deepEqual(readFileSync(join(directory, 'requests.json')), initial);
	});
	afterEach(() => rmSync(root, { force: true, recursive: true }));

	it('lets one caller dispatch and requires a fresh decision after the lock is released', async () => {
		const results = await Promise.all([ask(first), ask(backup)]);
		assert.deepEqual(results.sort(), ['busy', 'stalled']);
		assert.equal(core.requests.length, 1);
		assert.equal(await ask(backup), 'review-required');
		const saved = await inspect();
		assert(saved.state === 'missing' && saved.previousAttempt);
		const contents = readFileSync(join(directory, 'requests.json'), 'utf8');
		assert.deepEqual(JSON.parse(JSON.parse(contents).history).attempts, {
			[block.hash]: saved.previousAttempt
		});
		assert.equal(await ask(backup, saved.previousAttempt), 'stalled');
		assert.equal(await ask(first, saved.previousAttempt), 'review-required');
		assert.equal(core.requests.length, 2);
	});

	it('consumes the approval even if Core loses the reply and the owner reopens storage', async () => {
		core.failure = new Error('Lost reply');
		await assert.rejects(ask(first), /Lost reply/);
		assert.deepEqual(core.requests, [[block.hash, 0]]);
		core = new LocalCore();
		assert.equal(await ask(first), 'review-required');
		assert.deepEqual(core.requests, []);
	});

	it('blocks requests when any peer already has this height in flight', async () => {
		core.peers[1].transport_protocol_type = 'v1';
		core.peers[1].session_id = '';
		core.peers[1].inflight = [108];
		const checked = await inspect();
		assert(checked.state === 'missing' && checked.inFlight);
		assert.deepEqual(checked.sources, [first]);
		assert.equal(await ask(first), 'in-flight');
		assert.equal(await ask(backup), 'disconnected');
		assert.deepEqual(core.requests, []);
	});

	it('rejects ID reuse at the very same endpoint and binds decisions to the gap', async () => {
		core.peers[0].session_id = 'dd'.repeat(32);
		assert.equal(await ask(first), 'review-required');
		assert.equal(
			await ask({ ...backup, address: 'elsewhere' }),
			'review-required'
		);
		assert.equal(await ask({ ...backup, tip: block.hash }), 'review-required');
		assert.equal(await ask({ ...backup, blockHash: tip }), 'review-required');
		assert.deepEqual(core.requests, []);
		const updated = await inspect();
		assert(updated.state === 'missing');
		assert.equal(await ask(updated.sources[0]), 'stalled');
		assert.deepEqual(core.requests, [[block.hash, 0]]);
	});

	it('reports the original connection gone when its ID is reassigned during the wait', async () => {
		const pending = ask(first);
		core.trigger = (): void => {
			if (core.requests.length) core.peers[0].session_id = 'ef'.repeat(32);
		};
		assert.equal(await pending, 'disconnected');
		assert.deepEqual(core.requests, [[block.hash, 0]]);
	});

	it('avoids a redundant request after a late block during peer review', async () => {
		core.trigger = (): void => {
			core.local = true;
		};
		assert.equal(await ask(first), 'available');
		assert.deepEqual(await inspect(), { state: 'available' });
		assert.deepEqual(readFileSync(join(directory, 'requests.json')), initial);
		assert.deepEqual(core.requests, []);
	});

	it('stops on stale chain data, malformed sessions and invalid timeouts', async () => {
		await assert.rejects(
			requestSharedLndRegtestBlock(core, scan, directory, first, null, 0),
			/Invalid block wait/
		);
		core.peers[0].session_id = '';
		await assert.rejects(ask(first), /Invalid Core hash/);
		core.peers = [peer(0), peer(0)];
		await assert.rejects(inspect(), /Invalid history peer/);
		core.peers = [peer(0)];
		core.trigger = (): void => {
			core.best = block.hash;
		};
		await assert.rejects(ask(first), /Changed restoration tip/);
		assert.deepEqual(core.requests, []);
	});

	it('does not submit if the durable attempt record is unreadable or invalid', async () => {
		const file = join(directory, 'requests.json');
		writeFileSync(file, 'bad json');
		await assert.rejects(ask(first));
		writeFileSync(file, JSON.stringify({ [block.hash]: 'invalid' }));
		await assert.rejects(ask(backup), /Missing history record/);
		assert.deepEqual(core.requests, []);
	});

	it('requires explicit setup and never adopts an existing request directory', async () => {
		const fresh = join(root, 'new');
		await assert.rejects(reviewLndRegtestBlockTransfer(core, scan, fresh));
		await assert.rejects(
			requestSharedLndRegtestBlock(core, scan, fresh, first, null, 5)
		);
		assert.throws(() => recoverLndRegtestHistory(fresh));
		assert(!existsSync(fresh) && !existsSync(fresh + '.roux-history'));
		mkdirSync(fresh);
		writeFileSync(
			join(fresh, 'requests.json'),
			JSON.stringify({ [block.hash]: tip })
		);
		assert.throws(() => initializeLndRegtestHistory(fresh));
		assert.throws(() => initializeLndRegtestHistory(directory));
		assert.throws(() => recoverLndRegtestHistory(directory));
		assert.deepEqual(core.requests, []);
	});

	it('invalidates unused selections after loss, even with an unchanged session and null prior', async () => {
		rmSync(directory, { recursive: true });
		await assert.rejects(inspect(), /history directory/);
		await assert.rejects(ask(first), /history directory/);
		assert.throws(() => initializeLndRegtestHistory(directory));
		assert(!existsSync(directory));
		assert.equal(recoverLndRegtestHistory(directory), 'recovered');
		const current = await inspect();
		assert(current.state === 'missing' && current.previousAttempt === null);
		assert.notEqual(current.sources[0].epoch, first.epoch);
		assert.equal(await ask(first), 'review-required');
		assert.equal(await ask(current.sources[0]), 'stalled');
		assert.deepEqual(core.requests, [[block.hash, 0]]);
	});

	it('retains both block revisions across recovery when the requests overlap', async () => {
		const second = new LocalCore();
		second.blockHash = 'dd'.repeat(32);
		const next = {
			...scan,
			missingBlock: { ...block, hash: second.blockHash }
		};
		const secondReview = (): ReturnType<typeof reviewLndRegtestBlockTransfer> =>
			reviewLndRegtestBlockTransfer(second, next, directory);
		const current = await secondReview();
		assert(current.state === 'missing');
		assert.deepEqual(
			await Promise.all([
				ask(first),
				requestSharedLndRegtestBlock(
					second,
					next,
					directory,
					current.sources[0],
					null,
					5
				)
			]),
			['stalled', 'stalled']
		);
		const one = await inspect();
		const two = await secondReview();
		assert(
			one.state === 'missing' &&
				two.state === 'missing' &&
				one.previousAttempt &&
				two.previousAttempt
		);
		assert.notEqual(one.previousAttempt, two.previousAttempt);
		renameSync(directory, directory + '.old');
		assert.equal(recoverLndRegtestHistory(directory), 'recovered');
		const a = await inspect();
		const b = await secondReview();
		assert(a.state === 'missing' && b.state === 'missing');
		assert.equal(a.previousAttempt, one.previousAttempt);
		assert.equal(b.previousAttempt, two.previousAttempt);
	});

	it('rejects an older nonempty backup restored in place and retains the last consumed ID', async () => {
		const file = join(directory, 'requests.json');
		await ask(first);
		const old = await inspect();
		assert(old.state === 'missing' && old.previousAttempt);
		const snapshot = readFileSync(file);
		await ask(backup, old.previousAttempt);
		const latest = await inspect();
		assert(
			latest.state === 'missing' &&
				latest.previousAttempt &&
				latest.previousAttempt !== old.previousAttempt
		);
		writeFileSync(file, snapshot);
		await assert.rejects(inspect(), /History directory changed/);
		await assert.rejects(
			ask(first, old.previousAttempt),
			/History directory changed/
		);
		renameSync(directory, directory + '.stale');
		assert.equal(recoverLndRegtestHistory(directory), 'recovered');
		const fresh = await inspect();
		assert(
			fresh.state === 'missing' &&
				fresh.previousAttempt === latest.previousAttempt
		);
		assert.equal(await ask(first, fresh.previousAttempt), 'review-required');
		assert.equal(
			await ask(fresh.sources[0], old.previousAttempt),
			'review-required'
		);
		assert.equal(await ask(fresh.sources[0]), 'review-required');
		assert.equal(core.requests.length, 2);
		assert.equal(await ask(fresh.sources[0], fresh.previousAttempt), 'stalled');
		assert.equal(core.requests.length, 3);
	});

	it('checks the directory again just before dispatch and excludes repair during a transfer', async () => {
		core.trigger = (): void => {
			renameSync(directory, directory + '.original');
			assert.equal(recoverLndRegtestHistory(directory), 'busy');
			cpSync(directory + '.original', directory, { recursive: true });
		};
		await assert.rejects(ask(first), /History directory changed/);
		assert.deepEqual(core.requests, []);
		core.trigger = undefined;
		await assert.rejects(inspect(), /History directory changed/);
		assert.throws(() => recoverLndRegtestHistory(directory), /Set aside/);
		renameSync(directory, directory + '.copy');
		assert.equal(recoverLndRegtestHistory(directory), 'recovered');
		const fresh = await inspect();
		assert(fresh.state === 'missing' && fresh.previousAttempt === null);
	});

	it('refuses linked directories and request files without overwriting them', async () => {
		const file = join(directory, 'requests.json');
		const original = readFileSync(file);
		linkSync(file, directory + '.link');
		await assert.rejects(inspect(), /history file/);
		await assert.rejects(ask(first), /history file/);
		renameSync(directory, directory + '.saved');
		symlinkSync(directory + '.saved', directory);
		await assert.rejects(ask(first), /history directory/);
		assert.throws(() => recoverLndRegtestHistory(directory));
		assert.deepEqual(readFileSync(file), original);
		assert.deepEqual(core.requests, []);
	});

	it('never rebuilds a missing, copied or damaged anchor from the working directory', async () => {
		await ask(first);
		const anchor = directory + '.roux-history';
		renameSync(anchor, anchor + '.old');
		await assert.rejects(inspect());
		await assert.rejects(ask(first));
		cpSync(anchor + '.old', anchor, { recursive: true });
		await assert.rejects(inspect(), /Invalid history anchor/);
		renameSync(directory, directory + '.old');
		assert.throws(
			() => recoverLndRegtestHistory(directory),
			/Invalid history anchor/
		);
		renameSync(anchor, anchor + '.copy');
		renameSync(anchor + '.old', anchor);
		writeFileSync(join(anchor, 'anchor.json'), '{}');
		assert.throws(
			() => recoverLndRegtestHistory(directory),
			/Missing history record/
		);
		assert(!existsSync(directory));
		core.local = true;
		assert.equal(await ask(first), 'available');
		assert.deepEqual(await inspect(), { state: 'available' });
		assert.equal(core.requests.length, 1);
	});

	it('refuses a different installation moved into both paths', async () => {
		const other = join(root, 'unrelated');
		initializeLndRegtestHistory(other);
		renameSync(directory, directory + '.old');
		renameSync(directory + '.roux-history', directory + '.previous');
		renameSync(other, directory);
		renameSync(other + '.roux-history', directory + '.roux-history');
		await assert.rejects(inspect(), /Invalid history anchor/);
		await assert.rejects(ask(first), /Invalid history anchor/);
		renameSync(directory, other);
		assert.throws(
			() => recoverLndRegtestHistory(directory),
			/Invalid history anchor/
		);
		assert.deepEqual(core.requests, []);
	});

	it('allows at most one repair when four processes find the same missing path', async function () {
		this.timeout(30000);
		assert.equal(await ask(first), 'stalled');
		const saved = await inspect();
		assert(saved.state === 'missing' && saved.previousAttempt);
		renameSync(directory, directory + '.missing');
		const workers = Array.from({ length: 4 }, () =>
			fork(join(__dirname, 'fixtures/lnd-history-repair.cjs'), [], {
				execArgv: ['--no-strip-types', '-r', 'ts-node/register/transpile-only']
			})
		);
		const exits = workers.map((child) => once(child, 'exit'));
		const messages = (): Promise<string[]> =>
			Promise.all(
				workers.map(async (child, index): Promise<string> => {
					const [value] = await Promise.race([
						once(child, 'message'),
						exits[index]
					]);
					assert.equal(typeof value, 'string');
					return value;
				})
			);
		try {
			assert((await messages()).every((value) => value === 'ready'));
			const result = messages();
			for (const child of workers) child.send(directory);
			const outcomes = await result;
			assert(
				outcomes.every((value) =>
					['busy', 'occupied', 'recovered'].includes(value)
				)
			);
			assert((await Promise.all(exits)).every(([code]) => code === 0));
			if (outcomes.every((value) => value === 'busy')) {
				// Concurrent SQLite lock upgrades can all yield. Recheck before repair.
				assert(!existsSync(directory));
				assert.equal(recoverLndRegtestHistory(directory), 'recovered');
			} else
				assert.equal(
					outcomes.filter((value) => value === 'recovered').length,
					1
				);
			const repaired = await inspect();
			assert(
				repaired.state === 'missing' &&
					repaired.previousAttempt === saved.previousAttempt
			);
			assert.equal(await ask(first, saved.previousAttempt), 'review-required');
			assert.equal(core.requests.length, 1);
		} finally {
			for (const child of workers)
				if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
			await Promise.all(exits);
		}
	});

	it('keeps consumed intent through crashes during the two writes and the subsequent repair', async function () {
		this.timeout(30000);
		const killAfterCommit = (operation: string): void => {
			const child = spawnSync(
				process.execPath,
				[
					'--no-strip-types',
					'-r',
					'ts-node/register/transpile-only',
					join(__dirname, 'fixtures/lnd-history-crash.cjs'),
					directory,
					operation,
					block.hash
				],
				{ timeout: 10000, encoding: 'utf8' }
			);
			if (child.error) throw child.error;
			assert.equal(child.signal, 'SIGKILL', child.stderr);
		};
		killAfterCommit('record');
		await assert.rejects(inspect(), /History directory changed/);
		await assert.rejects(ask(first), /History directory changed/);
		const anchor = join(directory + '.roux-history', 'anchor.json');
		const attempt = JSON.parse(JSON.parse(readFileSync(anchor, 'utf8')).history)
			.attempts[block.hash];
		assert(attempt);
		renameSync(directory, directory + '.old');
		killAfterCommit('repair');
		assert(!existsSync(directory));
		await assert.rejects(inspect());
		assert.equal(recoverLndRegtestHistory(directory), 'recovered');
		const current = await inspect();
		assert(current.state === 'missing' && current.previousAttempt === attempt);
		assert.equal(await ask(first, attempt), 'review-required');
		assert.equal(await ask(current.sources[0]), 'review-required');
		assert.deepEqual(core.requests, []);
		assert.equal(await ask(current.sources[0], attempt), 'stalled');
	});

	for (const close of [false, true]) {
		it(
			close
				? 'refuses to send on a replacement socket after peer inspection'
				: 'uses a single Core connection from inspection through submission',
			async () => {
				const seen: string[] = [];
				const server = createServer((req, res) => {
					let data = '';
					req.on('data', (body) => {
						data += body;
					});
					req.on('end', () => {
						const { method } = JSON.parse(data);
						seen.push(method);
						if (close) res.setHeader('Connection', 'close');
						res.end(JSON.stringify({ result: {} }));
					});
				});
				server.listen(0, '127.0.0.1');
				await once(server, 'listening');
				try {
					const address = server.address();
					assert(address && typeof address !== 'string');
					const chain = new BitcoinCoreChain({
						host: '127.0.0.1',
						port: address.port,
						user: 'local',
						pass: 'test'
					});
					const result = chain.withRpcConnection(async (sender) => {
						await sender.rpc('getpeerinfo');
						await sender.rpc('getblockfrompeer', [block.hash, 0]);
					});
					if (close)
						await assert.rejects(result, /Core RPC connection changed/);
					else await result;
					assert.deepEqual(
						seen,
						close ? ['getpeerinfo'] : ['getpeerinfo', 'getblockfrompeer']
					);
				} finally {
					server.close();
					await once(server, 'close');
				}
			}
		);
	}
});
