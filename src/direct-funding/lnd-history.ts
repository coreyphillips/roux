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

/** No automatic downloads. A successful request only schedules a transfer.
 * Resume the normal scan to verify any bytes that subsequently arrive. */
export async function requestLndRegtestScanBlock(
	core: Core,
	scan: ILndRegtestScanPending,
	peerId: number
): Promise<'requested' | 'available'> {
	const { missingBlock, state, phase, height, tip, cursorHeight } = scan;
	if (
		state !== 'scanning' ||
		phase !== 'blocks' ||
		!missingBlock ||
		!Number.isSafeInteger(height) ||
		!Number.isSafeInteger(cursorHeight) ||
		cursorHeight < 0 ||
		cursorHeight >= height ||
		missingBlock.height !== cursorHeight + 1 ||
		!Number.isSafeInteger(peerId) ||
		peerId < 0
	)
		throw new Error('Expected a missing scan block and local peer ID');
	const block = { height: missingBlock.height, hash: hash(missingBlock.hash) };
	await verifyPrunedBlock(core, { height, hash: hash(tip) }, block);
	try {
		const found = await core.rpc<IChainBlock>('getblock', [block.hash, 1]);
		if (found.hash !== block.hash || found.height !== block.height)
			throw new Error('Unexpected restored block');
		if ((await core.rpc('getbestblockhash')) !== tip)
			throw new Error('Changed restoration tip');
		return 'available';
	} catch (error) {
		if (!isPrunedBlock(error)) throw error;
	}
	if ((await core.rpc('getbestblockhash')) !== tip)
		throw new Error('Changed restoration tip');
	const ack = await core.rpc('getblockfrompeer', [block.hash, peerId]);
	if (
		!ack ||
		typeof ack !== 'object' ||
		Array.isArray(ack) ||
		Object.keys(ack).length
	)
		throw new Error('Unexpected block request reply');
	return 'requested';
}
