import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import {
	findFundingSpends,
	stillOnChain
} from '../../src/direct-funding/lnd-chain';

const id = (n: number): string => n.toString(16).padStart(64, '0');
const funding = new Transaction();
funding.addInput(Buffer.from(id(101), 'hex').reverse(), 4);
funding.addInput(Buffer.from(id(102), 'hex').reverse(), 7);
funding.addOutput(Buffer.from('51', 'hex'), 150000);
const txid = funding.getId();
const requestId = id(103);
const payer = { txid: id(101), vout: 4 };
const provider = { txid: id(102), vout: 7 };
const output = { txid, vout: 0 };

interface IRow {
	txid: string;
	vout: number;
	spendingtxid?: string;
}
interface IBlock {
	hash: string;
	height: number;
	previousblockhash: string;
	tx: { txid: string; vin: IRow[] }[];
}
function recentChain(): {
	blocks: IBlock[];
	polls: IRow[][];
	read: () => ReturnType<typeof findFundingSpends>;
} {
	const blocks: IBlock[] = Array.from({ length: 13 }, (_, i) => ({
		hash: id(20 - i),
		height: 20 - i,
		previousblockhash: id(19 - i),
		tx: []
	}));
	const polls: IRow[][] = [0, 1].map(() =>
		[payer, provider, output].map((r) => ({ ...r }))
	);
	let next = 0;
	const core = {
		async rpc<T>(method: string, params?: unknown[]): Promise<T> {
			if (method === 'gettxspendingprevout') {
				assert.deepEqual(params, [[payer, provider, output]]);
				return polls[next++] as T;
			}
			assert.equal(method, 'getblock');
			assert.equal(params?.[1], 2);
			const block = blocks.find((b) => b.hash === params?.[0]);
			assert(
				block && block.height >= 9,
				'unexpected block outside search window'
			);
			return block as T;
		}
	};
	return {
		blocks,
		polls,
		read: () => findFundingSpends(core, funding, 20, id(20))
	};
}

describe('Funding history on the local chain', () => {
	it('distinguishes a different tip at the same height from normal extension', async () => {
		const previous = { requestId, txid, height: 15, tip: id(15) };
		const active = {
			async rpc<T>(method: string, params?: unknown[]): Promise<T> {
				assert.equal(method, 'getblockhash');
				assert.deepEqual(params, [15]);
				return id(15) as T;
			}
		};
		assert(await stillOnChain(active, previous, requestId, txid, 20));
		assert.equal(
			await stillOnChain(
				active,
				{ ...previous, tip: id(14) },
				requestId,
				txid,
				15
			),
			false
		);
		assert.equal(
			await stillOnChain(active, previous, requestId, txid, 14),
			false
		);
		for (const change of [
			{ height: 0 },
			{ height: 1.5 },
			{ tip: 'bad' },
			{ requestId: id(104) },
			{ txid: id(105) }
		])
			await assert.rejects(
				stillOnChain(active, { ...previous, ...change }, requestId, txid, 20),
				/Invalid/
			);
	});
	it('reports exact prevouts for both contributors and ignores other outputs of the same transaction', async () => {
		const { blocks, polls, read } = recentChain();
		for (const rows of polls) rows[0].spendingtxid = id(201);
		blocks[1].tx.push({ txid: id(202), vin: [{ ...payer, vout: 0 }] });
		blocks[11].tx.push({ txid: id(203), vin: [provider] });
		assert.deepEqual(await read(), [
			{ target: 'payer', txid: id(201), confirmations: 0 },
			{ target: 'provider', txid: id(203), confirmations: 12 }
		]);
	});
	it('separates a spend of the funding output from the original funding inputs', async () => {
		const { blocks, read } = recentChain();
		blocks[3].tx.push({ txid, vin: [payer, provider] });
		blocks[0].tx.push({ txid: id(204), vin: [output] });
		assert.deepEqual(await read(), [
			{ target: 'funding', txid: id(204), confirmations: 1 }
		]);
	});
	it('does not infer conflict from missing evidence or a spend beyond the scan window', async () => {
		const { blocks, read } = recentChain();
		blocks[12].tx.push({ txid: id(203), vin: [payer] });
		assert.deepEqual(await read(), []);
	});
	it('rejects mismatched rows, stale ancestry and changes during the mempool scan', async () => {
		const reordered = recentChain();
		reordered.polls[0].reverse();
		await assert.rejects(reordered.read(), /prevouts/);
		const stale = recentChain();
		stale.blocks[2].height++;
		await assert.rejects(stale.read(), /block/);
		const changed = recentChain();
		changed.polls[1][1].spendingtxid = id(205);
		await assert.rejects(changed.read(), /changed/);
		const malformed = recentChain();
		malformed.polls[0][0].spendingtxid = 'invalid';
		await assert.rejects(malformed.read(), /hash/);
		const duplicated = recentChain();
		duplicated.polls[0][0].spendingtxid = id(201);
		duplicated.blocks[0].tx.push({ txid: id(202), vin: [payer] });
		await assert.rejects(duplicated.read(), /Inconsistent/);
	});
});

// The old observation and current tip have independent heights. Only the
// original headers survive. The competing transaction is on the active chain.
function replacementChain(
	activeLength = 25,
	oldLength = 24,
	confirmations = 0
): {
	read: () => ReturnType<typeof findFundingSpends>;
	blocks: IBlock[];
	headers: Omit<IBlock, 'tx'>[];
	polls: IRow[][];
} {
	const base = 300;
	const tip = base + activeLength;
	const depth = Math.max(
		12,
		activeLength,
		activeLength - oldLength + confirmations
	);
	const saved = base + oldLength;
	const oldHash = (h: number): string => id(h === base ? base : h + 1000);
	const headers = Array.from({ length: oldLength }, (_, n) => ({
		height: saved - n,
		hash: oldHash(saved - n),
		previousblockhash: oldHash(saved - n - 1)
	}));
	const blocks: IBlock[] = Array.from({ length: depth }, (_, n) => ({
		height: tip - n,
		hash: id(tip - n),
		previousblockhash: id(tip - n - 1),
		tx: []
	}));
	const polls = [0, 1].map(() =>
		[payer, provider, output].map((r) => ({ ...r }))
	);
	let header = 0;
	let active = 0;
	let poll = 0;
	const core = {
		async rpc<T>(method: string, params?: unknown[]): Promise<T> {
			switch (method) {
				case 'getblockhash':
					assert(Number(params?.[0]) <= tip);
					return id(Number(params?.[0])) as T;
				case 'getblockheader':
					assert.deepEqual(params, [oldHash(saved - header)]);
					return headers[header++] as T;
				case 'gettxspendingprevout':
					assert.deepEqual(params, [[payer, provider, output]]);
					return polls[poll++] as T;
				case 'getblock':
					assert.deepEqual(params, [id(tip - active), 2]);
					if (!blocks[active]) throw new Error('Missing block body');
					return blocks[active++] as T;
				case 'getbestblockhash':
					assert.equal(header, oldLength);
					assert.equal(active, depth);
					assert.equal(poll, 2);
					return id(tip) as T;
				default:
					throw new Error('Unexpected call ' + method);
			}
		}
	};
	return {
		blocks,
		headers,
		polls,
		read: () =>
			findFundingSpends(core, funding, tip, id(tip), {
				height: saved,
				hash: oldHash(saved),
				spends: [{ confirmations }]
			})
	};
}

describe('Replacement history from a displaced funding observation', () => {
	it('rechecks a confirmed spend below a shallow fork after the tip grows', async () => {
		const { blocks, read } = replacementChain(40, 1, 6);
		blocks[44].tx.push({ txid: id(203), vin: [payer] });
		assert.deepEqual(await read(), [
			{ target: 'payer', txid: id(203), confirmations: 45 }
		]);
	});
	it('checks both exact inputs across the twelve-block boundary', async () => {
		const { blocks, read } = replacementChain();
		blocks[3].tx.push({ txid: id(913), vin: [{ ...provider, vout: 1 }] });
		blocks[11].tx.push({ txid: id(914), vin: [provider] });
		blocks[12].tx.push({ txid: id(915), vin: [payer] });
		assert.deepEqual(await read(), [
			{ target: 'provider', txid: id(914), confirmations: 12 },
			{ target: 'payer', txid: id(915), confirmations: 13 }
		]);
	});
	it('follows a taller saved branch and recognizes a moved funding output spend', async () => {
		const { blocks, read } = replacementChain(17, 25);
		blocks[16].tx.push({ txid, vin: [payer, provider] });
		blocks[15].tx.push({ txid: id(916), vin: [output] });
		assert.deepEqual(await read(), [
			{ target: 'funding', txid: id(916), confirmations: 16 }
		]);
	});
	it('checks the first replacement block at the limit and refuses either branch beyond it', async () => {
		const { blocks, read } = replacementChain(288, 288);
		blocks[287].tx.push({ txid: id(917), vin: [payer] });
		assert.deepEqual(await read(), [
			{ target: 'payer', txid: id(917), confirmations: 288 }
		]);
		for (const chain of [replacementChain(289, 24), replacementChain(24, 289)])
			await assert.rejects(chain.read(), /Incomplete recovery history/);
	});
	it('rejects an inconsistent old header or a disconnected active history', async () => {
		for (const change of [{ height: 3 }, { hash: id(301) }]) {
			const chain = replacementChain();
			Object.assign(chain.headers[2], change);
			await assert.rejects(chain.read(), /Inconsistent recovery header/);
		}
		const broken = replacementChain();
		broken.blocks[24].previousblockhash = id(280);
		await assert.rejects(broken.read(), /Inconsistent common ancestor/);
	});
	it('discards an early hit if a deeper block is missing or the mempool changes', async () => {
		const missing = replacementChain();
		missing.blocks[0].tx.push({ txid: id(917), vin: [payer] });
		missing.blocks.length = 19;
		await assert.rejects(missing.read(), /Missing block body/);
		const changed = replacementChain();
		changed.blocks[19].tx.push({ txid: id(918), vin: [provider] });
		changed.polls[1][0].spendingtxid = id(919);
		await assert.rejects(changed.read(), /changed during review/);
	});
	it('keeps absent evidence unresolved after a complete walk', async () => {
		assert.deepEqual(await replacementChain().read(), []);
	});
});
