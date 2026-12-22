/** Request one missing block only at the local operator's direction. */
import { setTimeout as sleep } from 'node:timers/promises';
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
export async function missing(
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
	return scanSources(core, scan, peerIds);
}

async function scanSources(
	core: Core,
	scan: ILndRegtestScanPending,
	peerIds: readonly number[],
	sessionId?: string
): Promise<LndRegtestScanSources> {
	const ids = [...new Set(peerIds)];
	if (!ids.every(validId)) throw new Error('Expected local peer IDs');
	const { tip } = scan;
	if (!(await missing(core, scan))) return { state: 'available' };
	const peers =
		await core.rpc<{ id: number; version: number; session_id?: string }[]>(
			'getpeerinfo'
		);
	const live = new Set<number>();
	for (const peer of peers) {
		if (
			!validId(peer.id) ||
			!Number.isSafeInteger(peer.version) ||
			peer.version < 0
		)
			throw new Error('Invalid history peer');
		if (
			peer.version > 0 &&
			(sessionId === undefined || sessionId === peer.session_id)
		)
			live.add(peer.id);
	}
	await checkTip(core, tip);
	const connected = ids.filter((id) => live.has(id));
	return connected.length
		? { state: 'connected', peerIds: connected }
		: { state: 'disconnected' };
}

async function schedule(
	core: Core,
	block: IChainBlock,
	peerId: number
): Promise<void> {
	const ack = await core.rpc('getblockfrompeer', [block.hash, peerId]);
	if (
		!ack ||
		typeof ack !== 'object' ||
		Array.isArray(ack) ||
		Object.keys(ack).length
	)
		throw new Error('Unexpected block request reply');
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
	await schedule(core, block, peerId);
	// Core may have scheduled this request on a branch that is now stale.
	await checkTip(core, tip);
	return 'requested';
}

export type LndRegtestBlockDelivery =
	| 'available'
	| 'stalled'
	| 'disconnected'
	| 'no-reply';

export interface ILndRegtestBlockTransfer {
	request(peerId: number, waitMs: number): Promise<LndRegtestBlockDelivery>;
}

// Only this invocation sees its RPC reply. An earlier peer can still
// deliver a block after the owner has requested it from a different peer.
export async function waitForBlock(
	core: Core,
	gap: ILndRegtestScanPending,
	block: IChainBlock,
	peerId: number,
	waitMs: number,
	pinned?: { sender: Core; sessionId: string }
): Promise<LndRegtestBlockDelivery> {
	const deadline = performance.now() + waitMs;
	const reply: { acknowledged: boolean; error?: unknown } = {
		acknowledged: false
	};
	// Keep checking local data even if the scheduling reply is delayed.
	// Both handlers are attached before polling, including for late errors.
	void schedule(pinned?.sender ?? core, block, peerId).then(
		() => {
			reply.acknowledged = true;
		},
		(error: unknown) => {
			reply.error = error;
		}
	);
	for (;;) {
		const current = await scanSources(core, gap, [peerId], pinned?.sessionId);
		if ('error' in reply) {
			const { error } = reply;
			// A prior delivery can race the final check before submission.
			if (
				error instanceof BitcoinCoreRpcError &&
				error.method === 'getblockfrompeer' &&
				error.code === -1 &&
				error.message === 'getblockfrompeer: Block already downloaded (-1)' &&
				!(await missing(core, gap))
			)
				return 'available';
			throw error;
		}
		if (current.state !== 'connected') return current.state;
		const remaining = deadline - performance.now();
		if (remaining <= 0) return reply.acknowledged ? 'stalled' : 'no-reply';
		await sleep(Math.min(250, remaining));
	}
}

export function checkBlockWait(waitMs: number): void {
	if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 2147483647)
		throw new Error('Invalid block wait');
}

/** One gap on one Core connection. Each call explicitly selects one peer.
 * The wait begins at submission. Read-only RPCs have their own timeouts.
 * Discard this handle on reconnect, a changed gap or a new chain tip. */
export function createLndRegtestBlockTransfer(
	core: Core,
	scan: ILndRegtestScanPending,
	peerIds: readonly number[]
): ILndRegtestBlockTransfer {
	const gap = {
		...scan,
		missingBlock: scan.missingBlock && { ...scan.missingBlock }
	};
	const selected = new Set(peerIds);
	if (![...selected].every(validId)) throw new Error('Expected local peer IDs');
	const attempted = new Set<number>();
	let busy = false;
	return {
		async request(peerId, waitMs): Promise<LndRegtestBlockDelivery> {
			if (!selected.has(peerId)) throw new Error('Unselected history peer');
			checkBlockWait(waitMs);
			if (busy) throw new Error('Block request in progress');
			busy = true;
			try {
				const source = await getLndRegtestScanSources(core, gap, [peerId]);
				if (source.state !== 'connected') return source.state;
				// A previous transfer may have landed during peer inspection.
				const block = await missing(core, gap);
				if (!block) return 'available';
				if (attempted.has(peerId))
					throw new Error('Already requested from this peer');
				attempted.add(peerId);
				return await waitForBlock(core, gap, block, peerId, waitMs);
			} finally {
				busy = false;
			}
		}
	};
}
