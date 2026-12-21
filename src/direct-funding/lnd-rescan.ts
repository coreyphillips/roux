/** A private, disposable cache of chain evidence. Nothing in this file
 * reserves a coin, replaces the original observation or permits a spend. */
import { crypto } from 'bitcoinjs-lib';
import { IWalletDataStorage, isEphemeralStorage } from '../storage';
import {
	blockSpenders,
	Core,
	hash,
	IChainBlock,
	IDisplacedBlock,
	spendBoundary,
	IPrevout,
	ISpend,
	mempoolSpenders
} from './lnd-chain';
import { isPrunedBlock, verifyPrunedBlock } from './lnd-history';

const batchSize = 96;
export interface ILndRegtestScanPending {
	state: 'scanning';
	phase: 'headers' | 'blocks';
	cursorHeight: number;
	height: number;
	tip: string;
	restarted: boolean;
	/** First unverified block. A scheduled request never advances the cursor. */
	missingBlock?: IChainBlock;
}

interface IHit {
	index: number;
	height: number;
	txid: string;
}
interface IProgress {
	binding: string;
	tip: IChainBlock;
	cursor: IChainBlock;
	ancestor?: IChainBlock;
	startHeight?: number;
	hits: IHit[];
}

// Detect accidental corruption. The cache, like the ledger, must be local
// and trusted. Its checksum cannot authenticate a restored wallet.
const digest = (value: unknown): string =>
	crypto.sha256(Buffer.from(JSON.stringify(value))).toString('hex');

function validBlock(block: IChainBlock): boolean {
	return (
		!!block &&
		Number.isSafeInteger(block.height) &&
		block.height >= 0 &&
		hash(block.hash) === block.hash
	);
}

function restore(
	raw: string,
	binding: string,
	saved: IDisplacedBlock,
	count: number
): IProgress {
	const { data, checksum }: { data: IProgress; checksum: string } =
		JSON.parse(raw);
	if (
		!data ||
		data.binding !== binding ||
		checksum !== digest(data) ||
		!validBlock(data.cursor) ||
		!validBlock(data.tip) ||
		!Array.isArray(data.hits)
	)
		throw new Error('Invalid rescan progress');
	const { ancestor, cursor, hits, tip } = data;
	if (!ancestor) {
		if (
			data.startHeight !== undefined ||
			cursor.height > saved.height ||
			hits.length ||
			(cursor.height === saved.height && cursor.hash !== saved.hash)
		)
			throw new Error('Invalid rescan header position');
		return data;
	}
	const first = data.startHeight;
	const boundary = spendBoundary(saved);
	if (
		!validBlock(ancestor) ||
		first === undefined ||
		!Number.isSafeInteger(first) ||
		first < Math.min(boundary, Math.max(0, ancestor.height - 12)) ||
		first > Math.min(boundary, ancestor.height, Math.max(0, tip.height - 12)) ||
		ancestor.height > saved.height ||
		ancestor.height > tip.height ||
		cursor.height < first ||
		cursor.height > tip.height ||
		hits.length > count ||
		new Set(hits.map((hit) => hit.index)).size !== hits.length
	)
		throw new Error('Invalid rescan block position');
	for (const hit of hits) {
		if (
			!Number.isInteger(hit.index) ||
			hit.index < 0 ||
			hit.index >= count ||
			!Number.isSafeInteger(hit.height) ||
			hit.height <= first ||
			hit.height > cursor.height
		)
			throw new Error('Invalid rescan spend');
		hash(hit.txid);
	}
	return data;
}

/** Walk old headers down, then active blocks up. Only confirmed matches
 * survive a batch. A growing chain can extend the checked prefix. */
export async function resumeOutpointScan(
	core: Core,
	store: IWalletDataStorage,
	requestId: string,
	points: IPrevout[],
	saved: IDisplacedBlock,
	tip: IChainBlock
): Promise<ILndRegtestScanPending | ISpend[]> {
	if (isEphemeralStorage(store) || !store.commitWalletData)
		throw new Error('Rescan needs durable atomic storage');
	if (!validBlock(saved) || !saved.height || !validBlock(tip) || !points.length)
		throw new Error('Invalid rescan request');
	const boundary = spendBoundary(saved);
	const binding = digest([
		hash(requestId),
		saved.height,
		saved.hash,
		points,
		...(boundary < saved.height ? [boundary] : [])
	]);
	const key = 'lnd-rescan:v1:' + binding;
	const raw = store.loadWalletData(key);
	const previous =
		raw === null ? undefined : restore(raw, binding, saved, points.length);
	const activeHash = async (height: number): Promise<string> =>
		hash(await core.rpc<string>('getblockhash', [height]));
	const active = async (block: IChainBlock): Promise<boolean> =>
		block.height <= tip.height &&
		(await activeHash(block.height)) === block.hash;
	if (await active(saved)) throw new Error('Original recovery block is active');
	// A transient fork can leave a stale block cursor even when the
	// original tip returns. Header cursors follow the displaced branch.
	const restarted =
		!!previous &&
		(!(await active(previous.tip)) ||
			(!!previous.ancestor &&
				(!(await active(previous.ancestor)) ||
					!(await active(previous.cursor)))));
	const data: IProgress =
		previous && !restarted
			? previous
			: { binding, tip, cursor: saved, hits: [] };
	data.tip = tip;
	const before = await mempoolSpenders(core, points);
	let remaining = batchSize;
	while (!data.ancestor && remaining > 0) {
		const { cursor } = data;
		if (await active(cursor)) {
			data.ancestor = cursor;
			const start = Math.min(
				boundary,
				cursor.height,
				Math.max(0, tip.height - 12)
			);
			data.startHeight = start;
			if (start < cursor.height)
				data.cursor = { height: start, hash: await activeHash(start) };
			break;
		}
		if (!cursor.height) throw new Error('Missing common ancestor');
		const header = await core.rpc<IChainBlock & { previousblockhash: string }>(
			'getblockheader',
			[cursor.hash]
		);
		if (header.hash !== cursor.hash || header.height !== cursor.height)
			throw new Error('Inconsistent recovery header');
		data.cursor = {
			height: cursor.height - 1,
			hash: hash(header.previousblockhash)
		};
		remaining--;
	}
	let missingBlock: IChainBlock | undefined;
	while (data.ancestor && data.cursor.height < tip.height && remaining > 0) {
		const height = data.cursor.height + 1;
		const current = await activeHash(height);
		let block;
		try {
			block = await blockSpenders(core, points, current, height);
		} catch (error) {
			if (!isPrunedBlock(error)) throw error;
			missingBlock = { height, hash: current };
			await verifyPrunedBlock(core, tip, missingBlock);
			const header = await core.rpc<
				IChainBlock & { previousblockhash: string }
			>('getblockheader', [current]);
			if (
				header.hash !== current ||
				header.height !== height ||
				header.previousblockhash !== data.cursor.hash
			)
				throw new Error('Inconsistent pruned block header');
			break;
		}
		const { parent, found } = block;
		if (
			parent !== data.cursor.hash ||
			(height === data.ancestor.height && current !== data.ancestor.hash)
		)
			throw new Error('Broken rescan ancestry');
		for (const hit of found) {
			if (data.hits.some((other) => other.index === hit.index))
				throw new Error('Inconsistent rescan spends');
			data.hits.push({ ...hit, height });
		}
		data.cursor = { height, hash: current };
		remaining--;
	}

	const after = await mempoolSpenders(core, points);
	if (after.some((txid, i) => txid !== before[i]))
		throw new Error('Funding spend changed during review');
	const spends: ISpend[] = [];
	after.forEach((txid, index) => {
		if (txid === undefined) return;
		if (data.hits.some((hit) => hit.index === index))
			throw new Error('Inconsistent rescan spends');
		spends.push({ index, txid, confirmations: 0 });
	});
	const done = !!data.ancestor && data.cursor.height === tip.height;
	if (
		(done && data.cursor.hash !== tip.hash) ||
		(data.ancestor && !done && !(await active(data.cursor))) ||
		(await core.rpc('getbestblockhash')) !== tip.hash
	)
		throw new Error('Changed recovery tip');
	const value = JSON.stringify({ data, checksum: digest(data) });
	store.commitWalletData([{ key, expected: raw, value }]);
	if (store.loadWalletData(key) !== value)
		throw new Error('Rescan progress changed during commit');
	if ((await core.rpc('getbestblockhash')) !== tip.hash)
		throw new Error('Changed recovery tip after rescan commit');
	if (!done)
		return {
			state: 'scanning',
			phase: data.ancestor ? 'blocks' : 'headers',
			cursorHeight: data.cursor.height,
			height: tip.height,
			tip: tip.hash,
			restarted,
			...(missingBlock ? { missingBlock } : {})
		};
	for (const { index, txid, height } of data.hits.slice().reverse())
		spends.push({ index, txid, confirmations: tip.height - height + 1 });
	return spends;
}
