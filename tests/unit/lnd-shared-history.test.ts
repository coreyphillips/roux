import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
	existsSync,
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
				return block.hash as T;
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
	let directory: string;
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
		directory = mkdtempSync(join(tmpdir(), 'roux-shared-block-'));
		core = new LocalCore();
		const review = await inspect();
		assert(
			review.state === 'missing' &&
				!review.inFlight &&
				review.previousAttempt === null
		);
		[first, backup] = review.sources;
		assert(!existsSync(join(directory, 'requests.json')));
	});
	afterEach(() => rmSync(directory, { force: true, recursive: true }));

	it('lets one caller dispatch and requires a fresh decision after the lock is released', async () => {
		const results = await Promise.all([ask(first), ask(backup)]);
		assert.deepEqual(results.sort(), ['busy', 'stalled']);
		assert.equal(core.requests.length, 1);
		assert.equal(await ask(backup), 'review-required');
		const saved = await inspect();
		assert(saved.state === 'missing' && saved.previousAttempt);
		const contents = readFileSync(join(directory, 'requests.json'), 'utf8');
		assert.deepEqual(JSON.parse(contents), {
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
		assert(!existsSync(join(directory, 'requests.json')));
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
		await assert.rejects(ask(backup), /Invalid Core hash/);
		assert.deepEqual(core.requests, []);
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
