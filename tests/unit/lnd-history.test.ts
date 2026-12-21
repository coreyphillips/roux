import assert from 'node:assert/strict';
import {
	requestLndRegtestScanBlock,
	ILndRegtestScanPending
} from '../../src/lnd';
import { BitcoinCoreRpcError } from '../../src/swaps/bitcoin-core-chain';

const tip = 'ab'.repeat(32);
const hash = 'cd'.repeat(32);
const missingBlock = { hash, height: 108 };
const scan: ILndRegtestScanPending = {
	state: 'scanning',
	phase: 'blocks',
	cursorHeight: 107,
	height: 500,
	tip,
	restarted: false,
	missingBlock
};
const message = 'Block not available (pruned data)';

function fixture(): {
	state: {
		active: string;
		best: string;
		chain: string;
		pruned: boolean;
		syncing: boolean;
		block: unknown;
		reply: unknown;
		requests: unknown[][];
	};
	request: (input?: ILndRegtestScanPending, peer?: number) => Promise<string>;
} {
	const state = {
		active: hash,
		best: tip,
		chain: 'regtest',
		pruned: true,
		syncing: false,
		block: new BitcoinCoreRpcError('getblock', -1, message) as unknown,
		reply: {} as unknown,
		requests: [] as unknown[][]
	};
	const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
		switch (method) {
			case 'getblockchaininfo':
				return {
					chain: state.chain,
					pruned: state.pruned,
					blocks: 500,
					bestblockhash: tip,
					initialblockdownload: state.syncing
				} as T;
			case 'getblockhash':
				assert.deepEqual(params, [108]);
				return state.active as T;
			case 'getbestblockhash':
				return state.best as T;
			case 'getblock':
				assert.deepEqual(params, [hash, 1]);
				if (state.block instanceof Error) throw state.block;
				return state.block as T;
			case 'getblockfrompeer':
				state.requests.push(params);
				if (state.reply instanceof Error) throw state.reply;
				return state.reply as T;
			default:
				throw new Error('Unexpected RPC ' + method);
		}
	};
	return {
		state,
		request: (input = scan, peer = 0) =>
			requestLndRegtestScanBlock({ rpc }, input, peer)
	};
}

describe('Requesting an unavailable stock LND scan block', () => {
	it('requests one exact hash from the chosen peer and rechecks local availability', async () => {
		const { state, request } = fixture();
		assert.equal(await request(), 'requested');
		assert.deepEqual(state.requests, [[hash, 0]]);
		state.block = missingBlock;
		assert.equal(await request(scan, 4), 'available');
		assert.equal(state.requests.length, 1);
	});
	it('does not request stale, malformed or non-regtest history', async () => {
		const { state, request } = fixture();
		for (const patch of [
			{ missingBlock: undefined },
			{ phase: 'headers' as const },
			{ cursorHeight: 109 },
			{ height: 107 },
			{ tip: hash },
			{ missingBlock: { height: 108, hash: tip } }
		])
			await assert.rejects(request({ ...scan, ...patch }));
		for (const peer of [-1, 0.5, NaN])
			await assert.rejects(request(scan, peer));
		for (const patch of [
			{ chain: 'main' },
			{ syncing: true },
			{ pruned: false },
			{ active: tip },
			{ best: hash }
		]) {
			const prior = { ...state };
			Object.assign(state, patch);
			await assert.rejects(request());
			Object.assign(state, prior);
		}
		assert.deepEqual(state.requests, []);
	});
	it('propagates other failures and rejects mismatched local bytes', async () => {
		const { state, request } = fixture();
		for (const err of [
			new Error(message),
			new BitcoinCoreRpcError('getblockheader', -1, message),
			new BitcoinCoreRpcError('getblock', -5, message),
			new BitcoinCoreRpcError(
				'getblock',
				-1,
				'Block not available (not fully downloaded)'
			)
		]) {
			state.block = err;
			await assert.rejects(request(), (e) => e === err);
		}
		state.block = { height: 108, hash: tip };
		await assert.rejects(request(), /Unexpected restored block/);
		assert.deepEqual(state.requests, []);
	});
	it('leaves a failed or ambiguous request unresolved without retrying', async () => {
		const { state, request } = fixture();
		state.reply = new Error('Lost reply');
		await assert.rejects(request(), /Lost reply/);
		assert.equal(state.requests.length, 1);
		state.reply = null;
		await assert.rejects(request(scan, 5), /Unexpected block request reply/);
		assert.deepEqual(state.requests, [
			[hash, 0],
			[hash, 5]
		]);
	});
});
