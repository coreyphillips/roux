import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	FileStorage,
	IWalletDataStorage,
	MemoryStorage,
	WalletDataConflict
} from '../../src/storage';
import { BitcoinCoreRpcError } from '../../src/swaps/bitcoin-core-chain';
import { resumeOutpointScan } from '../../src/direct-funding/lnd-rescan';

const id = (n: number): string => n.toString(16).padStart(64, '0');
const request = id(7000);
const point = { txid: id(7100), vout: 3 };
const original = (height: number): string => id(height + 10000);
const shared = 100;
const saved: {
	height: number;
	hash: string;
	spends?: { confirmations: number }[];
} = { height: 406, hash: original(406) };

const initial = {
	height: 407,
	offset: 0,
	changeAt: 0,
	checks: 0,
	polls: 0,
	movedAt: 0,
	spend: 105,
	missing: 0,
	pruned: 0,
	badHeader: false,
	broken: 0,
	staleCursor: 0,
	returnAtPoll: 0,
	mempool: false
};

function history(height = 407): {
	state: typeof initial & { headers: number[]; blocks: number[] };
	read(
		progress: IWalletDataStorage,
		observation?: typeof saved,
		requestId?: string
	): ReturnType<typeof resumeOutpointScan>;
} {
	const state = {
		...initial,
		height,
		headers: [] as number[],
		blocks: [] as number[]
	};
	const active = (h: number): string =>
		h <= shared ? original(h) : id(h + state.offset);
	const tip = (): { height: number; hash: string } => ({
		height: state.height,
		hash: active(state.height)
	});
	const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
		switch (method) {
			case 'getblockchaininfo':
				return {
					chain: 'regtest',
					pruned: true,
					initialblockdownload: false,
					blocks: state.height,
					bestblockhash: tip().hash
				} as T;
			case 'getbestblockhash':
				return (
					++state.checks === state.changeAt ? id(88888) : tip().hash
				) as T;
			case 'getblockhash': {
				const h = Number(params[0]);
				assert(h <= state.height);
				if (h === state.staleCursor && state.staleCursor) return id(9999) as T;
				return active(h) as T;
			}
			case 'getblockheader': {
				if (state.pruned && params[0] === active(state.pruned)) {
					return {
						height: state.pruned,
						hash: params[0],
						previousblockhash: state.badHeader
							? id(1)
							: active(state.pruned - 1)
					} as T;
				}
				const h = parseInt(String(params[0]), 16) - 10000;
				state.headers.push(h);
				assert(h > shared);
				return {
					height: h,
					hash: original(h),
					previousblockhash: original(h - 1)
				} as T;
			}
			case 'getblock': {
				const number = parseInt(String(params[0]), 16);
				const h = number - (number >= 10000 ? 10000 : state.offset);
				assert.deepEqual(params, [active(h), 2]);
				state.blocks.push(h);
				if (h === state.pruned)
					throw new BitcoinCoreRpcError(
						'getblock',
						-1,
						'Block not available (pruned data)'
					);
				if (h === state.missing) throw new Error('Missing block');
				const tx =
					h === state.spend
						? [{ txid: id(9000 + state.offset), vin: [point] }]
						: [];
				return {
					hash: active(h),
					height: h,
					previousblockhash: h === state.broken ? id(0) : active(h - 1),
					tx
				} as T;
			}
			case 'gettxspendingprevout': {
				const changed = ++state.polls === state.movedAt;
				if (state.returnAtPoll)
					state.offset = state.polls < state.returnAtPoll ? 1000 : 0;
				return [
					{
						...point,
						spendingtxid: changed || state.mempool ? id(7777) : undefined
					}
				] as T;
			}
			default:
				throw new Error('Unexpected rescan RPC ' + method);
		}
	};
	return {
		state,
		read: (
			progress: IWalletDataStorage,
			observation = saved,
			requestId = request
		): ReturnType<typeof resumeOutpointScan> =>
			resumeOutpointScan(
				{ rpc },
				progress,
				requestId,
				[point],
				observation,
				tip()
			)
	};
}

describe('Resuming a displaced stock LND observation', () => {
	let root: string;
	const store = (): FileStorage => new FileStorage(join(root, 'progress.json'));
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'roux-rescan-'));
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));
	it('includes an earlier checkpoint spend when saving and resuming the first batch', async () => {
		const { state, read } = history(230);
		const prior = {
			height: 101,
			hash: original(101),
			spends: [{ confirmations: 6 }]
		};
		state.spend = 96;
		const batch = await read(store(), prior);
		assert(!Array.isArray(batch));
		assert.equal(state.blocks[0], 96);
		assert.deepEqual(await read(store(), prior), [
			{ index: 0, txid: id(9000), confirmations: 135 }
		]);
	});
	it('discards saved matches when the cursor is stale but the tip is active', async () => {
		const { state, read } = history(250);
		const prior = { height: 101, hash: original(101) };
		const batch = await read(store(), prior);
		assert(!Array.isArray(batch));
		state.staleCursor = batch.cursorHeight;
		state.pruned = 110;
		state.spend = 120;
		const retry = await read(store(), prior);
		assert(!Array.isArray(retry) && retry.restarted);
		assert.equal(retry.cursorHeight, 109);
		state.staleCursor = 0;
		state.pruned = 0;
		await read(store(), prior);
		assert.deepEqual(await read(store(), prior), [
			{ index: 0, txid: id(9000), confirmations: 131 }
		]);
	});
	it('never commits a partial cursor from a temporary fork', async () => {
		const { state, read } = history(250);
		const prior = { height: 101, hash: original(101) };
		state.returnAtPoll = 2;
		await assert.rejects(read(store(), prior), /Changed recovery/);
		const batch = await read(store(), prior);
		assert(!Array.isArray(batch) && !batch.restarted);
		assert.deepEqual(await read(store(), prior), [
			{ index: 0, txid: id(9000), confirmations: 146 }
		]);
	});
	it('reopens each batch without repeating old headers or exposing early hits', async () => {
		const { read, state } = history();
		for (const cursor of [310, 214, 118, 178, 274, 370]) {
			const result = await read(store());
			assert(!Array.isArray(result));
			assert.equal(result.cursorHeight, cursor);
			assert(!('spends' in result) && !('hits' in result));
		}
		state.height++;
		const hit = { index: 0, txid: id(9000), confirmations: 304 };
		assert.deepEqual(await read(store()), [hit]);
		assert.deepEqual(await read(store()), [hit]);
		assert.deepEqual(
			state.headers,
			Array.from({ length: 306 }, (_, i) => 406 - i)
		);
		assert.deepEqual(
			state.blocks,
			Array.from({ length: 308 }, (_, i) => 101 + i)
		);
	});
	it('discards a match on a newly displaced branch and starts from the saved observation', async () => {
		const { read, state } = history();
		for (let i = 0; i < 4; i++) await read(store());
		assert(state.blocks.includes(state.spend));
		state.offset = 1000;
		state.spend = 403;
		const result = await read(store());
		assert(
			!Array.isArray(result) && result.restarted && result.cursorHeight === 310
		);
		for (let i = 0; i < 5; i++) await read(store());
		assert.deepEqual(await read(store()), [
			{ index: 0, txid: id(10000), confirmations: 5 }
		]);
	});
	it('recovers after a shorter replacement supersedes a completed scan', async () => {
		const { read, state } = history(130);
		const observation = { height: 110, hash: original(110) };
		assert.deepEqual(await read(store(), observation), [
			{ index: 0, txid: id(9000), confirmations: 26 }
		]);
		state.height = 117;
		state.offset = 1000;
		state.spend = 0;
		assert.deepEqual(await read(store(), observation), []);
	});
	it('binds each cursor to its request and original block', async () => {
		const { read } = history();
		await read(store());
		for (const [start, requestId] of [
			[406, id(7001)],
			[400, request]
		] as const) {
			const result = await read(
				store(),
				{ height: start, hash: original(start) },
				requestId
			);
			assert(!Array.isArray(result) && result.cursorHeight === start - 96);
		}
		const resumed = await read(store());
		assert(!Array.isArray(resumed) && resumed.cursorHeight === 214);
	});
	it('saves only the contiguous prefix through repeated gaps and lost replies', async () => {
		const { read, state } = history(130);
		const observation = { height: 110, hash: original(110) };
		const resume = (): ReturnType<typeof read> => read(store(), observation);
		state.pruned = 101;
		const gap = await resume();
		assert(!Array.isArray(gap));
		assert.deepEqual(gap.missingBlock, { height: 101, hash: id(101) });
		assert.equal(gap.cursorHeight, 100);
		assert.deepEqual(await resume(), gap);
		state.pruned = 108;
		const partial = await resume();
		assert(
			!Array.isArray(partial) && !('spends' in partial) && !('hits' in partial)
		);
		assert.equal(partial.cursorHeight, 107);
		assert.deepEqual(partial.missingBlock, { height: 108, hash: id(108) });
		assert.deepEqual(await resume(), partial);
		// Previously verified history can be pruned again after restart.
		state.pruned = 105;
		assert.deepEqual(await resume(), [
			{ index: 0, txid: id(9000), confirmations: 26 }
		]);
		assert.equal(state.blocks.filter((h) => h === 105).length, 1);
	});
	it('discards partial spend evidence when a replacement supersedes a missing block', async () => {
		const { read, state } = history(130);
		const observation = { height: 110, hash: original(110) };
		state.pruned = 108;
		const gap = await read(store(), observation);
		assert(!Array.isArray(gap) && gap.missingBlock);
		state.offset = 1000;
		state.spend = 120;
		const changed = await read(store(), observation);
		assert(!Array.isArray(changed) && changed.restarted);
		assert.deepEqual(changed.missingBlock, { height: 108, hash: id(1108) });
		state.pruned = 0;
		assert.deepEqual(await read(store(), observation), [
			{ index: 0, txid: id(10000), confirmations: 11 }
		]);
	});
	it('never checkpoints a gap with an inconsistent header or changing view', async () => {
		const { read, state } = history(130);
		const resume = (): ReturnType<typeof read> =>
			read(store(), { height: 110, hash: original(110) });
		state.pruned = 110;
		state.badHeader = true;
		await assert.rejects(resume(), /Inconsistent pruned block header/);
		state.badHeader = false;
		state.movedAt = state.polls + 2;
		await assert.rejects(resume(), /changed during review/);
		state.changeAt = state.checks + 1;
		await assert.rejects(resume(), /Changed recovery tip/);
		const result = await resume();
		assert(!Array.isArray(result) && result.cursorHeight === 109);
		assert.equal(state.blocks.filter((h) => h === 101).length, 4);
	});
	it('never advances a cursor on an unavailable block or a broken parent', async () => {
		const { read, state } = history();
		for (let i = 0; i < 3; i++) await read(store());
		state.missing = 158;
		await assert.rejects(read(store()), /Missing block/);
		state.missing = 0;
		state.broken = 170;
		await assert.rejects(read(store()), /Broken rescan ancestry/);
		state.broken = 0;
		const next = await read(store());
		assert(!Array.isArray(next) && next.cursorHeight === 178);
		assert.equal(state.blocks.filter((h) => h === 101).length, 3);
	});
	it('rejects a moving tip before publication and rechecks it after persistence', async () => {
		const { read, state } = history();
		state.changeAt = 1;
		await assert.rejects(read(store()), /Changed recovery tip/);
		state.changeAt = 3;
		await assert.rejects(read(store()), /after rescan commit/);
		const next = await read(store());
		assert(!Array.isArray(next) && next.cursorHeight === 214);
	});
	it('refreshes mempool evidence and never saves an unconfirmed match', async () => {
		const { read, state } = history();
		state.spend = 0;
		state.movedAt = 2;
		await assert.rejects(read(store()), /changed during review/);
		state.mempool = true;
		for (let i = 0; i < 6; i++) await read(store());
		state.mempool = false;
		assert.deepEqual(await read(store()), []);
		state.mempool = true;
		assert.deepEqual(await read(store()), [
			{ index: 0, txid: id(7777), confirmations: 0 }
		]);
	});
	it('serializes concurrent workers and refuses stale updates', async () => {
		const { read } = history();
		const outcomes = await Promise.allSettled([read(store()), read(store())]);
		assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
		const failed = outcomes.find((o) => o.status === 'rejected');
		assert(
			failed?.status === 'rejected' &&
				failed.reason instanceof WalletDataConflict
		);
		const result = await read(store());
		assert(!Array.isArray(result) && result.cursorHeight === 214);
	});
	it('refuses volatile storage, corrupted records and lost writes', async () => {
		const { read } = history();
		await assert.rejects(read(new MemoryStorage()), /durable/);
		await assert.rejects(
			read({
				loadWalletData: () => null,
				saveWalletData: () => {},
				commitWalletData: () => {}
			}),
			/progress changed/
		);
		await read(store());
		const broken = store();
		const load = broken.loadWalletData.bind(broken);
		broken.loadWalletData = (key): string =>
			load(key)!.replace('"height":310', '"height":309');
		await assert.rejects(read(broken), /Invalid rescan progress/);
	});
});
