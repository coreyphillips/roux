/** Request one missing block only at the local operator's direction. */
import { BitcoinCoreRpcError } from '../swaps/bitcoin-core-chain';
import { Core, hash, IChainBlock } from './lnd-chain';
import type { ILndRegtestScanPending } from './lnd-rescan';

export function isPrunedBlock(error: unknown): boolean {
	return (
		error instanceof BitcoinCoreRpcError &&
		error.method === 'getblock' &&
		error.code === -1 &&
		error.message === 'getblock: Block not available (pruned data) (-1)'
	);
}

export async function verifyPrunedBlock(
	core: Core,
	tip: IChainBlock,
	block: IChainBlock
): Promise<void> {
	const info = await core.rpc<{
		chain: string;
		initialblockdownload: boolean;
		pruned: boolean;
		bestblockhash: string;
		blocks: number;
	}>('getblockchaininfo');
	if (
		info.chain !== 'regtest' ||
		info.initialblockdownload !== false ||
		info.pruned !== true ||
		info.blocks !== tip.height ||
		info.bestblockhash !== tip.hash ||
		(await core.rpc('getblockhash', [block.height])) !== block.hash
	)
		throw new Error(
			'Missing block requires the same synced pruned regtest chain'
		);
}

async function checkTip(core: Core, tip: string): Promise<void> {
	if ((await core.rpc('getbestblockhash')) !== tip)
		throw new Error('Changed restoration tip');
}

// Read the exact gap again. The tip and hash must still match even when
// only a recent part of the branch was replaced.
async function missing(
	core: Core,
	scan: ILndRegtestScanPending
): Promise<IChainBlock | undefined> {
	const { missingBlock, state, phase, height, tip, cursorHeight } = scan;
	if (
		state !== 'scanning' ||
		phase !== 'blocks' ||
		!missingBlock ||
		!Number.isSafeInteger(height) ||
		!Number.isSafeInteger(cursorHeight) ||
		cursorHeight < 0 ||
		cursorHeight >= height ||
		missingBlock.height !== cursorHeight + 1
	)
		throw new Error('Expected a missing scan block');
	const block = { height: missingBlock.height, hash: hash(missingBlock.hash) };
	await verifyPrunedBlock(core, { height, hash: hash(tip) }, block);
	try {
		const found = await core.rpc<IChainBlock>('getblock', [block.hash, 1]);
		if (found.hash !== block.hash || found.height !== block.height)
			throw new Error('Unexpected restored block');
		await checkTip(core, tip);
		return undefined;
	} catch (error) {
		if (!isPrunedBlock(error)) throw error;
	}
	await checkTip(core, tip);
	return block;
}

function validId(id: number): boolean {
	return Number.isSafeInteger(id) && id >= 0;
}

export type LndRegtestScanSources =
	| { state: 'available' | 'disconnected' }
	| { state: 'connected'; peerIds: number[] };

/** Inspect only the peers selected for this session. A connection does
 * not establish that the peer can serve a block. Never request it here. */
export async function getLndRegtestScanSources(
	core: Core,
	scan: ILndRegtestScanPending,
	peerIds: readonly number[]
): Promise<LndRegtestScanSources> {
	const ids = [...new Set(peerIds)];
	if (!ids.every(validId)) throw new Error('Expected local peer IDs');
	const { tip } = scan;
	if (!(await missing(core, scan))) return { state: 'available' };
	const peers =
		await core.rpc<{ id: number; version: number }[]>('getpeerinfo');
	const live = new Set<number>();
	for (const peer of peers) {
		if (
			!validId(peer.id) ||
			!Number.isSafeInteger(peer.version) ||
			peer.version < 0
		)
			throw new Error('Invalid history peer');
		if (peer.version > 0) live.add(peer.id);
	}
	await checkTip(core, tip);
	const connected = ids.filter((id) => live.has(id));
	return connected.length
		? { state: 'connected', peerIds: connected }
		: { state: 'disconnected' };
}

/** No automatic downloads. A successful request only schedules a transfer.
 * Resume the normal scan to verify any bytes that subsequently arrive. */
export async function requestLndRegtestScanBlock(
	core: Core,
	scan: ILndRegtestScanPending,
	peerId: number
): Promise<'requested' | 'available'> {
	if (!validId(peerId)) throw new Error('Expected a local peer ID');
	const { tip } = scan;
	const block = await missing(core, scan);
	if (!block) return 'available';
	const ack = await core.rpc('getblockfrompeer', [block.hash, peerId]);
	if (
		!ack ||
		typeof ack !== 'object' ||
		Array.isArray(ack) ||
		Object.keys(ack).length
	)
		throw new Error('Unexpected block request reply');
	// Core may have scheduled this request on a branch that is now stale.
	await checkTip(core, tip);
	return 'requested';
}
