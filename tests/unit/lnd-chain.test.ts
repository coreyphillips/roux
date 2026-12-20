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
function chain(): {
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
		const { blocks, polls, read } = chain();
		for (const rows of polls) rows[0].spendingtxid = id(201);
		blocks[1].tx.push({ txid: id(202), vin: [{ ...payer, vout: 0 }] });
		blocks[11].tx.push({ txid: id(203), vin: [provider] });
		assert.deepEqual(await read(), [
			{ target: 'payer', txid: id(201), confirmations: 0 },
			{ target: 'provider', txid: id(203), confirmations: 12 }
		]);
	});
	it('separates a spend of the funding output from the original funding inputs', async () => {
		const { blocks, read } = chain();
		blocks[3].tx.push({ txid, vin: [payer, provider] });
		blocks[0].tx.push({ txid: id(204), vin: [output] });
		assert.deepEqual(await read(), [
			{ target: 'funding', txid: id(204), confirmations: 1 }
		]);
	});
	it('does not infer conflict from missing evidence or a spend beyond the scan window', async () => {
		const { blocks, read } = chain();
		blocks[12].tx.push({ txid: id(203), vin: [payer] });
		assert.deepEqual(await read(), []);
	});
	it('rejects mismatched rows, stale ancestry and changes during the mempool scan', async () => {
		const reordered = chain();
		reordered.polls[0].reverse();
		await assert.rejects(reordered.read(), /prevouts/);
		const stale = chain();
		stale.blocks[2].height++;
		await assert.rejects(stale.read(), /block/);
		const changed = chain();
		changed.polls[1][1].spendingtxid = id(205);
		await assert.rejects(changed.read(), /changed/);
		const malformed = chain();
		malformed.polls[0][0].spendingtxid = 'invalid';
		await assert.rejects(malformed.read(), /hash/);
		const duplicated = chain();
		duplicated.polls[0][0].spendingtxid = id(201);
		duplicated.blocks[0].tx.push({ txid: id(202), vin: [payer] });
		await assert.rejects(duplicated.read(), /Inconsistent/);
	});
});
