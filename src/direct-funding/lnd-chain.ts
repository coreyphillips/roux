/** Read-only Bitcoin evidence for the two-input, single-output regtest opening. */
import { Transaction } from 'bitcoinjs-lib';
import type { BitcoinCoreChain } from '../swaps/bitcoin-core-chain';

type Core = Pick<BitcoinCoreChain, 'rpc'>;
interface IPrevout {
	txid: string;
	vout: number;
}

export interface ILndFundingSpend {
	target: 'payer' | 'provider' | 'funding';
	txid: string;
	confirmations: number;
}

function hash(value: string): string {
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

/** Core 30 reports mempool spenders via gettxspendingprevout. Look only
 * through the last twelve active blocks for mined spends. No hit is unknown. */
export async function findFundingSpends(
	core: Core,
	funding: Transaction,
	height: number,
	tip: string
): Promise<ILndFundingSpend[]> {
	if (funding.ins.length !== 2 || funding.outs.length !== 1)
		throw new Error('Unexpected funding shape');
	const fundingId = funding.getId();
	const points = funding.ins.map((input) => ({
		txid: Buffer.from(input.hash).reverse().toString('hex'),
		vout: input.index
	}));
	points.push({ txid: fundingId, vout: 0 });
	const targets = ['payer', 'provider', 'funding'] as const;
	const mempool = async (): Promise<(string | undefined)[]> => {
		const rows = await core.rpc<(IPrevout & { spendingtxid?: string })[]>(
			'gettxspendingprevout',
			[points]
		);
		if (
			rows.length !== points.length ||
			!rows.every((r, i) => samePoint(r, points[i]))
		)
			throw new Error('Mismatched spending prevouts');
		return rows.map((row) => row.spendingtxid);
	};
	const before = await mempool();
	const spends: ILndFundingSpend[] = [];
	const add = (index: number, txid: string, confirmations: number): void => {
		if (txid === fundingId) return;
		const target = targets[index];
		if (spends.some((spend) => spend.target === target))
			throw new Error('Inconsistent funding spend evidence');
		spends.push({ target, txid: hash(txid), confirmations });
	};
	before.forEach((id, i) => {
		if (id !== undefined) add(i, id, 0);
	});

	// Follow the parent hashes from the same tip reviewed with LND.
	let blockHash = tip;
	for (let depth = 1; depth <= Math.min(height, 12); depth++) {
		const block = await core.rpc<{
			hash: string;
			height: number;
			previousblockhash: string;
			tx: { txid: string; vin: Partial<IPrevout>[] }[];
		}>('getblock', [blockHash, 2]);
		if (block.hash !== blockHash || block.height !== height - depth + 1)
			throw new Error('Inconsistent funding block');
		for (const tx of block.tx) {
			for (const input of tx.vin) {
				const index = points.findIndex((point) => samePoint(input, point));
				if (index >= 0) add(index, tx.txid, depth);
			}
		}
		blockHash = hash(block.previousblockhash);
	}
	// A replacement or eviction need not change the chain tip.
	const after = await mempool();
	if (!after.every((id, i) => id === before[i]))
		throw new Error('Funding spend changed during review');
	return spends;
}
