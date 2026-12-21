/** Read-only Bitcoin evidence for stock LND funding and recovery on regtest. */
import { Transaction } from 'bitcoinjs-lib';
import type { BitcoinCoreChain } from '../swaps/bitcoin-core-chain';

export type Core = Pick<BitcoinCoreChain, 'rpc'>;
export interface IPrevout {
	txid: string;
	vout: number;
}

export interface ILndFundingSpend {
	target: 'payer' | 'provider' | 'funding';
	txid: string;
	confirmations: number;
}

export function hash(value: string): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))
		throw new Error('Invalid Core hash');
	return value;
}

export interface ILndFundingCheckpoint {
	requestId: string;
	txid: string;
	height: number;
	tip: string;
}

/** A height alone cannot distinguish two branches. Keep the original
 * observation even when the replacement branch includes identical bytes. */
export async function stillOnChain(
	core: Core,
	previous: ILndFundingCheckpoint,
	requestId: string,
	txid: string,
	height: number
): Promise<boolean> {
	if (
		previous.requestId !== requestId ||
		previous.txid !== txid ||
		!Number.isSafeInteger(previous.height) ||
		previous.height <= 0
	)
		throw new Error('Invalid funding checkpoint');
	const expected = hash(previous.tip);
	if (previous.height > height) return false;
	return (
		hash(await core.rpc<string>('getblockhash', [previous.height])) === expected
	);
}

function samePoint(a: Partial<IPrevout>, b: IPrevout): boolean {
	return a.txid === b.txid && a.vout === b.vout;
}

export interface IChainBlock {
	height: number;
	hash: string;
}
export interface IDisplacedBlock extends IChainBlock {
	spends?: Pick<ILndFundingSpend, 'confirmations'>[];
}

// The cursor is exclusive. A spend with six confirmations at 131
// is in block 126, so the ascending walk must start after 125.
export function spendBoundary(saved: IDisplacedBlock): number {
	let boundary = saved.height;
	for (const { confirmations } of saved.spends ?? []) {
		if (
			!Number.isSafeInteger(confirmations) ||
			confirmations < 0 ||
			confirmations > saved.height
		)
			throw new Error('Invalid checkpoint spend depth');
		boundary = Math.min(boundary, saved.height - confirmations);
	}
	return boundary;
}

export interface ISpend {
	index: number;
	txid: string;
	confirmations: number;
}

// Bound work on both branches. Never return a partial replacement history.
const maxBranch = 288;
function incompleteHistory(): Error {
	return new Error(
		'Incomplete recovery history: branch exceeds ' + maxBranch + ' blocks'
	);
}
async function commonAncestor(
	core: Core,
	previous: IChainBlock,
	height: number
): Promise<IChainBlock> {
	let cursor = { height: previous.height, hash: hash(previous.hash) };
	if (!Number.isSafeInteger(cursor.height) || cursor.height <= 0)
		throw new Error('Invalid recovery block');
	for (;;) {
		const stale = previous.height - cursor.height;
		const active = height - cursor.height;
		if (active > maxBranch) throw incompleteHistory();
		if (active >= 0) {
			const current = await core.rpc<string>('getblockhash', [cursor.height]);
			if (hash(current) === cursor.hash) return cursor;
		}
		if (active === maxBranch || stale === maxBranch) throw incompleteHistory();
		if (cursor.height === 0) throw new Error('Missing common ancestor');
		const header = await core.rpc<IChainBlock & { previousblockhash: string }>(
			'getblockheader',
			[cursor.hash]
		);
		if (header.hash !== cursor.hash || header.height !== cursor.height)
			throw new Error('Inconsistent recovery header');
		cursor = {
			height: cursor.height - 1,
			hash: hash(header.previousblockhash)
		};
	}
}

export async function mempoolSpenders(
	core: Core,
	points: IPrevout[]
): Promise<(string | undefined)[]> {
	const rows = await core.rpc<(IPrevout & { spendingtxid?: string })[]>(
		'gettxspendingprevout',
		[points]
	);
	if (
		rows.length !== points.length ||
		!rows.every((r, i) => samePoint(r, points[i]))
	)
		throw new Error('Mismatched spending prevouts');
	return rows.map((row) =>
		row.spendingtxid === undefined ? undefined : hash(row.spendingtxid)
	);
}

export async function blockSpenders(
	core: Core,
	points: IPrevout[],
	blockHash: string,
	height: number
): Promise<{ parent: string; found: Pick<ISpend, 'index' | 'txid'>[] }> {
	const found: Pick<ISpend, 'index' | 'txid'>[] = [];
	const block = await core.rpc<{
		hash: string;
		height: number;
		previousblockhash: string;
		tx: { txid: string; vin: Partial<IPrevout>[] }[];
	}>('getblock', [blockHash, 2]);
	if (block.hash !== blockHash || block.height !== height)
		throw new Error('Inconsistent funding block');
	for (const tx of block.tx) {
		for (const input of tx.vin) {
			const index = points.findIndex((point) => samePoint(input, point));
			if (index >= 0) found.push({ index, txid: hash(tx.txid) });
		}
	}
	return { parent: hash(block.previousblockhash), found };
}

/** Check the mempool around a walk back from one tip. When a saved block
 * was displaced, cover the entire replacement branch and verify its join. */
export async function findOutpointSpends(
	core: Core,
	points: IPrevout[],
	tip: IChainBlock,
	displaced?: IDisplacedBlock
): Promise<ISpend[]> {
	const { height } = tip;
	if (!Number.isSafeInteger(height) || height < 0)
		throw new Error('Invalid chain height');
	const ancestor = displaced && (await commonAncestor(core, displaced, height));
	const depthLimit = Math.max(
		Math.min(height, 12),
		ancestor ? height - ancestor.height : 0,
		displaced ? height - spendBoundary(displaced) : 0
	);
	if (depthLimit > maxBranch) throw incompleteHistory();
	const before = await mempoolSpenders(core, points);
	const spends: ISpend[] = [];
	const add = (index: number, txid: string, confirmations: number): void => {
		if (spends.some((spend) => spend.index === index))
			throw new Error('Inconsistent funding spend evidence');
		spends.push({ index, txid: hash(txid), confirmations });
	};
	before.forEach((id, i) => {
		if (id !== undefined) add(i, id, 0);
	});

	// Follow the parent hashes from the same tip reviewed with LND.
	let blockHash = hash(tip.hash);
	if (ancestor?.height === height && blockHash !== ancestor.hash)
		throw new Error('Inconsistent common ancestor');
	for (let depth = 1; depth <= depthLimit; depth++) {
		const { parent, found } = await blockSpenders(
			core,
			points,
			blockHash,
			height - depth + 1
		);
		for (const { index, txid } of found) add(index, txid, depth);
		blockHash = parent;
		if (ancestor?.height === height - depth && blockHash !== ancestor.hash)
			throw new Error('Inconsistent common ancestor');
	}
	// A replacement or eviction need not change the chain tip.
	const after = await mempoolSpenders(core, points);
	if (!after.every((id, i) => id === before[i]))
		throw new Error('Funding spend changed during review');
	if (ancestor && (await core.rpc('getbestblockhash')) !== tip.hash)
		throw new Error('Changed recovery tip');
	return spends;
}

export async function findFundingSpends(
	core: Core,
	funding: Transaction,
	height: number,
	tip: string,
	displaced?: IDisplacedBlock
): Promise<ILndFundingSpend[]> {
	const spends = await findOutpointSpends(
		core,
		fundingPoints(funding),
		{ height, hash: tip },
		displaced
	);
	return fundingSpenders(funding, spends);
}

export function fundingPoints(funding: Transaction): IPrevout[] {
	if (funding.ins.length !== 2 || funding.outs.length !== 1)
		throw new Error('Unexpected funding shape');
	const fundingId = funding.getId();
	const points = funding.ins.map((input) => ({
		txid: Buffer.from(input.hash).reverse().toString('hex'),
		vout: input.index
	}));
	points.push({ txid: fundingId, vout: 0 });
	return points;
}

export function fundingSpenders(
	funding: Transaction,
	spends: ISpend[]
): ILndFundingSpend[] {
	const fundingId = funding.getId();
	const targets = ['payer', 'provider', 'funding'] as const;
	return spends
		.filter((row) => row.txid !== fundingId)
		.map(({ index, ...row }) => ({
			target: targets[index],
			...row
		}));
}
