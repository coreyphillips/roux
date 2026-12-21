/** A real P2P delay on a private regtest link. Only the test controller
 * can suspend a walletless archive or ask another peer for the block. */
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import {
	createLndRegtestBlockTransfer,
	ILndRegtestScanPending
} from '../../../src/lnd';
import { connectedPair } from './exit-history-switch';
import type { Session } from './session';

type Core = Session['core'];
interface IPeer {
	id: number;
	inflight: number[];
	bytesrecv_per_msg: { block?: number };
}
async function peer(core: Core, id: number): Promise<IPeer> {
	const peers = await core.rpc<IPeer[]>('getpeerinfo');
	const found = peers.find((p) => p.id === id);
	assert(found, 'Missing archive connection');
	return found;
}
const received = async (core: Core, id: number): Promise<number> =>
	(await peer(core, id)).bytesrecv_per_msg.block ?? 0;

// The first request stalls but its block lands before the operator
// selects the backup. Rechecking locally avoids a second disclosure.
export async function lateBeforeSwitch(
	core: Core,
	gap: ILndRegtestScanPending,
	primary: number,
	pause: () => () => void,
	wait: (hash: string) => Promise<void>
): Promise<void> {
	assert(gap.missingBlock);
	const { hash, height } = gap.missingBlock;
	const ids = await connectedPair(core, gap);
	const backup = ids.find((id) => id !== primary);
	assert(backup !== undefined);
	const requests: unknown[][] = [];
	const transfer = createLndRegtestBlockTransfer(
		{
			async rpc<T>(method: string, params?: unknown[]): Promise<T> {
				if (method === 'getblockfrompeer') requests.push(params ?? []);
				return core.rpc<T>(method, params);
			}
		},
		gap,
		ids
	);
	const resume = pause();
	try {
		assert.equal(await transfer.request(primary, 750), 'stalled');
		assert((await peer(core, primary)).inflight.includes(height));
	} finally {
		resume();
	}
	await wait(hash);
	assert.equal(await transfer.request(backup, 5000), 'available');
	assert.deepEqual(requests, [[hash, primary]]);
	console.log({ height, lateBeforeSwitch: true, requested: requests.length });
}

export async function interruptDelivery(
	core: Core,
	gap: ILndRegtestScanPending,
	primary: number,
	pause: () => () => void,
	limitedBackup: boolean,
	unchanged: () => Promise<void>
): Promise<void> {
	assert(gap.missingBlock);
	const { hash, height } = gap.missingBlock;
	const ids = await connectedPair(core, gap);
	const backup = ids.find((id) => id !== primary);
	assert(backup !== undefined && ids.includes(primary));
	const firstBytes = await received(core, primary);
	const otherBytes = await received(core, backup);
	const requests: unknown[][] = [];
	// Delay the first real RPC acknowledgement separately from the P2P
	// response. In the other run Core acknowledges immediately.
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let acknowledged = false;
	const client: Core = {
		async rpc<T>(method: string, params?: unknown[]): Promise<T> {
			if (method !== 'getblockfrompeer') return core.rpc<T>(method, params);
			assert(params);
			requests.push(params);
			const result = await core.rpc<T>(method, params);
			if (params[1] === primary) {
				acknowledged = true;
				if (!limitedBackup) await held;
			}
			return result;
		}
	};
	const transfer = createLndRegtestBlockTransfer(client, gap, ids);
	const resume = pause();
	try {
		const first = await transfer.request(primary, 750);
		assert.equal(first, limitedBackup ? 'stalled' : 'no-reply');
		assert(acknowledged);
		assert.deepEqual(requests, [[hash, primary]]);
		assert((await peer(core, primary)).inflight.includes(height));
		assert.equal(await received(core, primary), firstBytes);
		await unchanged();
		const second = await transfer.request(backup, 5000);
		assert.equal(second, limitedBackup ? 'disconnected' : 'available');
		if (limitedBackup) {
			// The backup pruned this block too and closed its connection.
			await unchanged();
		} else {
			assert((await received(core, backup)) > otherBytes);
			assert(!(await peer(core, primary)).inflight.includes(height));
		}
		assert.equal(await received(core, primary), firstBytes);
		console.log({ height, first, second, requested: requests.length });
	} finally {
		release();
		resume();
	}
	// Observe the original peer's late block even if Core already accepted
	// a copy from the backup. Neither reply can advance the scan itself.
	for (
		let i = 0;
		i < 100 && (await received(core, primary)) === firstBytes;
		i++
	)
		await sleep(50);
	assert((await received(core, primary)) > firstBytes);
	assert.deepEqual(requests, [
		[hash, primary],
		[hash, backup]
	]);
	if (limitedBackup) {
		// Core dropped the first request when the operator switched. The
		// late bytes crossed the socket, but the block is still pruned.
		await unchanged();
		assert.equal(await transfer.request(backup, 5000), 'disconnected');
		assert.equal(requests.length, 2);
		const approved = createLndRegtestBlockTransfer(client, gap, [primary]);
		assert.equal(await approved.request(primary, 5000), 'available');
		assert.equal(requests.length, 3);
		assert.deepEqual(requests[2], [hash, primary]);
	} else {
		assert.equal(await transfer.request(backup, 5000), 'available');
		assert.equal(requests.length, 2);
	}
	console.log({ height, lateBlock: true, requested: requests.length });
}
