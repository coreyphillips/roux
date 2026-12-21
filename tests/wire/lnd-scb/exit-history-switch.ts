/** Hold one real RPC reply across a branch switch. No owner can mine,
 * disconnect peers or schedule a block request through the child channel. */
import assert from 'node:assert/strict';
import {
	getLndRegtestScanSources,
	ILndRegtestScanPending,
	requestLndRegtestScanBlock
} from '../../../src/lnd';
import type { IFixture } from './exit-process';
import type { Session } from './session';

type Core = Session['core'];
export async function connectedPair(
	core: Core,
	gap: ILndRegtestScanPending
): Promise<number[]> {
	const peers = await core.rpc<{ id: number }[]>('getpeerinfo');
	const ids = peers.map((p) => p.id);
	assert.equal(new Set(ids).size, 2);
	assert.deepEqual(await getLndRegtestScanSources(core, gap, ids), {
		state: 'connected',
		peerIds: ids
	});
	return ids;
}

export async function checkDisconnected(
	core: Core,
	gap: ILndRegtestScanPending,
	ids: number[]
): Promise<void> {
	assert.equal(await core.rpc('getconnectioncount'), 0);
	assert.deepEqual(await getLndRegtestScanSources(core, gap, ids), {
		state: 'disconnected'
	});
	for (const id of ids)
		await assert.rejects(
			requestLndRegtestScanBlock(core, gap, id),
			/Peer does not exist/
		);
}

export async function interruptTransfer(
	core: Core,
	fixture: IFixture,
	gap: ILndRegtestScanPending,
	wait: (hash: string) => Promise<void>,
	scan?: (client: Core) => Promise<unknown>
): Promise<number[]> {
	const { history, changeBranch } = fixture;
	assert(history && changeBranch && gap.missingBlock);
	const ids = await connectedPair(core, gap);
	const hash = gap.missingBlock.hash;
	let changed = false;
	const held: Core = {
		async rpc<T>(method: string, params?: unknown[]): Promise<T> {
			const result = await core.rpc<T>(method, params);
			const target = scan
				? method === 'getblock' && params?.[1] === 2
				: method === 'getblockfrompeer';
			if (target && params?.[0] === hash) {
				assert(!changed);
				await wait(hash);
				await history.disconnect();
				assert.equal(await core.rpc('getconnectioncount'), 0);
				await changeBranch();
				changed = true;
			}
			return result;
		}
	};
	if (scan) {
		assert.equal(
			await requestLndRegtestScanBlock(core, gap, ids[1]),
			'requested'
		);
		await wait(hash);
		await assert.rejects(
			scan(held),
			/Missing block requires the same synced pruned regtest chain|Changed recovery tip/
		);
	} else {
		await assert.rejects(
			requestLndRegtestScanBlock(held, gap, ids[1]),
			/Changed restoration tip/
		);
	}
	assert(changed);
	assert.equal(await core.rpc('getconnectioncount'), 0);
	// The requested hash survived but its request belongs to a stale tip.
	assert.equal(await core.rpc('getblockhash', [gap.missingBlock.height]), hash);
	await assert.rejects(
		requestLndRegtestScanBlock(core, gap, ids[0]),
		/same synced pruned regtest chain/
	);
	await assert.rejects(
		getLndRegtestScanSources(core, gap, ids),
		/same synced pruned regtest chain/
	);
	return ids;
}
