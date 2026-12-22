/** Explicit coordination between local owners sharing a single regtest
 * Core node. Keep coordination state separate from the funding ledger. */
import { lockTransfer, readHistory, recordAttempt } from './lnd-history-store';
import type { BitcoinCoreChain } from '../swaps/bitcoin-core-chain';
import { Core, hash, IChainBlock } from './lnd-chain';
import {
	checkBlockWait,
	LndRegtestBlockDelivery,
	missing,
	waitForBlock
} from './lnd-history';
import type { ILndRegtestScanPending } from './lnd-rescan';

export interface ILndRegtestHistorySource {
	epoch: string;
	peerId: number;
	address: string;
	sessionId: string;
	blockHash: string;
	tip: string;
}

export type LndRegtestBlockReview =
	| { state: 'available' }
	| {
			state: 'missing';
			previousAttempt: string | null;
			inFlight: boolean;
			sources: ILndRegtestHistorySource[];
	  };

interface IPeer {
	id: number;
	version: number;
	addr: string;
	transport_protocol_type: string;
	session_id: string;
	inflight: number[];
}

async function connections(
	core: Core,
	block: IChainBlock,
	tip: string,
	epoch: string
): Promise<{
	inFlight: boolean;
	sources: ILndRegtestHistorySource[];
}> {
	const sources: ILndRegtestHistorySource[] = [];
	const ids = new Set<number>();
	let inFlight = false;
	for (const peer of await core.rpc<IPeer[]>('getpeerinfo')) {
		if (
			!Number.isSafeInteger(peer.id) ||
			peer.id < 0 ||
			ids.has(peer.id) ||
			!Number.isSafeInteger(peer.version) ||
			peer.version < 0 ||
			!Array.isArray(peer.inflight) ||
			!peer.inflight.every((h) => Number.isSafeInteger(h) && h >= 0)
		)
			throw new Error('Invalid history peer');
		ids.add(peer.id);
		// Core exposes heights here. A collision on another branch must wait.
		if (peer.inflight.includes(block.height)) inFlight = true;
		if (!peer.version || peer.transport_protocol_type !== 'v2') continue;
		if (typeof peer.addr !== 'string' || !peer.addr)
			throw new Error('Missing peer address');
		sources.push({
			epoch,
			peerId: peer.id,
			address: peer.addr,
			sessionId: hash(peer.session_id),
			blockHash: block.hash,
			tip
		});
	}
	if ((await core.rpc('getbestblockhash')) !== tip)
		throw new Error('Changed restoration tip');
	return { sources, inFlight };
}

/** No writes or downloads. A previous attempt may have reached Core even
 * if its owner crashed. Never treat the returned revision as consent. */
export async function reviewLndRegtestBlockTransfer(
	core: Core,
	scan: ILndRegtestScanPending,
	directory: string
): Promise<LndRegtestBlockReview> {
	const { tip } = scan;
	const block = await missing(core, scan);
	if (!block) return { state: 'available' };
	const { attempts, epoch } = readHistory(directory);
	return {
		state: 'missing',
		previousAttempt: attempts[block.hash] ?? null,
		...(await connections(core, block, tip, epoch))
	};
}

export type LndRegtestSharedDelivery =
	| LndRegtestBlockDelivery
	| 'busy'
	| 'in-flight'
	| 'review-required';

/** The caller chooses one reviewed v2 connection. Null approves only
 * the first submission. Replacements require the exact reviewed revision. */
export async function requestSharedLndRegtestBlock(
	core: Pick<BitcoinCoreChain, 'rpc' | 'withRpcConnection'>,
	scan: ILndRegtestScanPending,
	directory: string,
	source: ILndRegtestHistorySource,
	previousAttempt: string | null,
	waitMs: number
): Promise<LndRegtestSharedDelivery> {
	checkBlockWait(waitMs);
	const gap = {
		...scan,
		missingBlock: scan.missingBlock && { ...scan.missingBlock }
	};
	const chosen = { ...source };
	if (previousAttempt !== null) hash(previousAttempt);
	const block = await missing(core, gap);
	if (!block) return 'available';
	if (chosen.blockHash !== block.hash || chosen.tip !== gap.tip)
		return 'review-required';
	const lock = lockTransfer(directory, block.hash);
	if (!lock) return 'busy';
	try {
		const { attempts, epoch } = readHistory(directory);
		if (
			chosen.epoch !== epoch ||
			(attempts[block.hash] ?? null) !== previousAttempt
		)
			return 'review-required';
		return await core.withRpcConnection<LndRegtestSharedDelivery>(
			async (sender) => {
				if (!(await missing(sender, gap))) return 'available';
				const { sources, inFlight } = await connections(
					sender,
					block,
					gap.tip,
					epoch
				);
				const peer = sources.find((p) => p.peerId === chosen.peerId);
				if (!peer) return 'disconnected';
				if (
					peer.sessionId !== chosen.sessionId ||
					peer.address !== chosen.address
				)
					return 'review-required';
				if (inFlight) return 'in-flight';
				if (!(await missing(sender, gap))) return 'available';
				// Persist intent first. No cached peer ID or automatic replay survives
				// a crash. Even an ambiguous submission consumes the old approval.
				const saved = recordAttempt(
					directory,
					block.hash,
					epoch,
					previousAttempt
				);
				if (saved !== 'saved') return saved;
				return waitForBlock(core, gap, block, peer.peerId, waitMs, {
					sender,
					sessionId: peer.sessionId
				});
			}
		);
	} finally {
		lock.close();
	}
}
