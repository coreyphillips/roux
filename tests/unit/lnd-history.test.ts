import assert from 'node:assert/strict';
import {
	createLndRegtestBlockTransfer,
	ILndRegtestBlockTransfer,
	getLndRegtestScanSources,
	LndRegtestScanSources,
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
		peers: { id: number; version: number }[];
		moveOn?: string;
		inspections: number;
		onRequest?: () => void;
		onInspect?: () => void;
	};
	transfer: (
		ids?: readonly number[],
		input?: ILndRegtestScanPending
	) => ILndRegtestBlockTransfer;
	sources: (ids: readonly number[]) => Promise<LndRegtestScanSources>;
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
		requests: [] as unknown[][],
		peers: [
			{ id: 4, version: 70016 },
			{ id: 8, version: 70016 },
			{ id: 6, version: 0 }
		],
		moveOn: undefined as string | undefined,
		onRequest: undefined as (() => void) | undefined,
		onInspect: undefined as (() => void) | undefined,
		inspections: 0
	};
	const rpc = async <T>(method: string, params: unknown[] = []): Promise<T> => {
		if (method === state.moveOn) state.best = hash;
		switch (method) {
			case 'getpeerinfo':
				state.inspections++;
				state.onInspect?.();
				return state.peers as T;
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
				state.onRequest?.();
				if (state.reply instanceof Error) throw state.reply;
				return state.reply as T;
			default:
				throw new Error('Unexpected RPC ' + method);
		}
	};
	return {
		state,
		transfer: (ids = [4, 8], input = scan) =>
			createLndRegtestBlockTransfer({ rpc }, input, ids),
		sources: (ids) => getLndRegtestScanSources({ rpc }, scan, ids),
		request: (input = scan, peer = 0) =>
			requestLndRegtestScanBlock({ rpc }, input, peer)
	};
}

describe('Requesting an unavailable stock LND scan block', () => {
	it('shows only selected connected IDs without selecting or requesting a peer', async () => {
		const { state, sources } = fixture();
		const ids = [8, 0, 6, 4, 8];
		const check = sources(ids);
		ids.length = 0;
		assert.deepEqual(await check, { state: 'connected', peerIds: [8, 4] });
		assert.deepEqual(await sources([8, 99]), {
			state: 'connected',
			peerIds: [8]
		});
		assert.deepEqual(await sources([6, 10]), { state: 'disconnected' });
		assert.deepEqual(await sources([]), { state: 'disconnected' });
		assert.deepEqual(state.requests, []);
	});
	it('reports a total disconnect and requires a fresh selection for a returning peer', async () => {
		const { state, sources } = fixture();
		state.peers = [];
		assert.deepEqual(await sources([4, 8]), { state: 'disconnected' });
		state.peers = [{ id: 22, version: 70016 }];
		assert.deepEqual(await sources([4, 8]), { state: 'disconnected' });
		assert.deepEqual(await sources([22]), {
			state: 'connected',
			peerIds: [22]
		});
		assert.deepEqual(state.requests, []);
	});
	it('recognizes a late local delivery without connecting to a source', async () => {
		const { state, sources } = fixture();
		state.peers = [];
		state.block = missingBlock;
		assert.deepEqual(await sources([4]), { state: 'available' });
		assert.equal(state.inspections, 0);
		assert.deepEqual(state.requests, []);
	});
	it('rejects a changed tip while inspecting peers or reading an available block', async () => {
		for (const method of ['getpeerinfo', 'getblock']) {
			const { state, sources } = fixture();
			if (method === 'getblock') state.block = missingBlock;
			state.moveOn = method;
			await assert.rejects(sources([4]), /Changed restoration tip/);
			assert.deepEqual(state.requests, []);
		}
	});
	it('rejects a scheduled transfer on a stale tip without repeating it', async () => {
		const { state, request } = fixture();
		state.moveOn = 'getblockfrompeer';
		await assert.rejects(request(), /Changed restoration tip/);
		assert.deepEqual(state.requests, [[hash, 0]]);
	});
	it('fails closed on invalid IDs, malformed peer data and unrelated RPC failures', async () => {
		const { state, sources } = fixture();
		for (const id of [-1, 1.1, Infinity])
			await assert.rejects(sources([id]), /local peer IDs/);
		assert.equal(state.inspections, 0);
		state.peers = [{ id: 1, version: -1 }];
		await assert.rejects(sources([1]), /Invalid history peer/);
		state.block = new Error('Node unavailable');
		await assert.rejects(sources([1]), /Node unavailable/);
		assert.deepEqual(state.requests, []);
	});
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

describe('Switching history sources for one missing block', () => {
	it('keeps a stalled connection distinct from delivery and never selects a fallback', async () => {
		const { state, transfer } = fixture();
		const pending = transfer();
		assert.equal(await pending.request(4, 5), 'stalled');
		await assert.rejects(pending.request(4, 5), /Already requested/);
		assert.deepEqual(state.requests, [[hash, 4]]);
		assert.equal(await pending.request(8, 5), 'stalled');
		assert.deepEqual(state.requests, [
			[hash, 4],
			[hash, 8]
		]);
	});

	it('pins the gap and selection, rejecting concurrent or unselected requests', async () => {
		const { state, transfer } = fixture();
		const ids = [4, 8];
		const input = { ...scan, missingBlock: { ...missingBlock } };
		const pending = transfer(ids, input);
		input.missingBlock.hash = tip;
		input.tip = hash;
		ids.push(6);
		await assert.rejects(pending.request(6, 10), /Unselected/);
		const first = pending.request(4, 5);
		await assert.rejects(pending.request(8, 10), /in progress/);
		assert.equal(await first, 'stalled');
		assert.deepEqual(state.requests, [[hash, 4]]);
	});

	it('checks a late arrival before switching, including while reading the peer list', async () => {
		for (const during of [false, true]) {
			const { state, transfer } = fixture();
			const pending = transfer();
			assert.equal(await pending.request(4, 5), 'stalled');
			if (during)
				state.onInspect = (): void => {
					state.block = missingBlock;
				};
			else state.block = missingBlock;
			assert.equal(await pending.request(8, 10), 'available');
			assert.deepEqual(state.requests, [[hash, 4]]);
		}
	});

	it('observes a delivered block even if the scheduling reply never arrives', async () => {
		const { state, transfer } = fixture();
		state.reply = new Promise(() => {});
		state.onRequest = (): void => {
			state.block = missingBlock;
		};
		assert.equal(await transfer().request(4, 5000), 'available');
		assert.deepEqual(state.requests, [[hash, 4]]);
	});

	it('isolates late successes and errors from a subsequent explicit request', async () => {
		for (const failed of [false, true]) {
			const { state, transfer } = fixture();
			let finish!: () => void;
			state.reply = new Promise((resolve, reject) => {
				finish = (): void =>
					failed ? reject(new Error('Late failure')) : resolve({});
			});
			const pending = transfer();
			assert.equal(await pending.request(4, 5), 'no-reply');
			assert.deepEqual(state.requests, [[hash, 4]]);
			state.reply = {};
			state.onRequest = (): void => {
				finish();
				state.block = missingBlock;
			};
			assert.equal(await pending.request(8, 10), 'available');
			assert.deepEqual(state.requests, [
				[hash, 4],
				[hash, 8]
			]);
		}
	});

	it('does not carry over an old peer ID or retry when both sources leave', async () => {
		const { state, transfer } = fixture();
		state.onRequest = (): void => {
			state.peers = [{ id: 9, version: 70016 }];
		};
		const pending = transfer();
		assert.equal(await pending.request(4, 20), 'disconnected');
		assert.equal(await pending.request(8, 20), 'disconnected');
		await assert.rejects(pending.request(9, 20), /Unselected/);
		assert.deepEqual(state.requests, [[hash, 4]]);
	});

	it('refuses a stale tip while waiting or before switching to a connected peer', async () => {
		const { state, transfer } = fixture();
		const pending = transfer();
		state.moveOn = 'getblockfrompeer';
		await assert.rejects(pending.request(4, 5), /Changed restoration tip/);
		await assert.rejects(pending.request(8, 5), /Changed restoration tip/);
		assert.deepEqual(state.requests, [[hash, 4]]);
	});

	it('requires a matching local block after an already-downloaded race', async () => {
		for (const present of [true, false]) {
			const { state, transfer } = fixture();
			state.reply = new BitcoinCoreRpcError(
				'getblockfrompeer',
				-1,
				'Block already downloaded'
			);
			if (present)
				state.onRequest = (): void => {
					state.block = missingBlock;
				};
			const result = transfer().request(8, 5);
			if (present) assert.equal(await result, 'available');
			else await assert.rejects(result, /Block already downloaded/);
			assert.deepEqual(state.requests, [[hash, 8]]);
		}
	});

	it('propagates failed and malformed schedules with no implicit retry', async () => {
		const { state, transfer } = fixture();
		const pending = transfer();
		state.reply = new Error('RPC unavailable');
		await assert.rejects(pending.request(4, 5), /RPC unavailable/);
		state.reply = null;
		await assert.rejects(
			pending.request(8, 5),
			/Unexpected block request reply/
		);
		assert.deepEqual(state.requests, [
			[hash, 4],
			[hash, 8]
		]);
	});

	it('rejects invalid timeouts, peers and stale hashes before submission', async () => {
		const { state, transfer } = fixture();
		assert.throws(() => transfer([-1]), /Expected local peer IDs/);
		for (const ms of [-1, 0, 1.1, NaN, Infinity, 2147483648])
			await assert.rejects(transfer().request(4, ms), /Invalid block wait/);
		state.active = tip;
		await assert.rejects(transfer().request(4, 10), /same synced/);
		assert.deepEqual(state.requests, []);
	});
});
