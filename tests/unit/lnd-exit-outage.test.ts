import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import {
	checkRecoveryBlock,
	locateRecoveryTransaction
} from '../wire/lnd-scb/exit-chain';
import type { IBlock } from '../wire/lnd-scb/exit-journal';

const tx = new Transaction();
tx.addInput(Buffer.alloc(32, 1), 0, 144);
tx.addOutput(Buffer.from([0x51]), 99500);
tx.setWitness(0, [Buffer.from([1])]);
const tip = { height: 2300, hash: 'ab'.repeat(32) };
const pin = { height: 2299, hash: 'cd'.repeat(32) };
const bytes = { hex: tx.toHex() };
const included = { ...bytes, blockhash: pin.hash, confirmations: 2 };

function locate(
	row: unknown,
	ids: unknown = [],
	block?: IBlock
): Promise<IBlock | undefined> {
	const rpc = async <T>(method: string, params?: unknown[]): Promise<T> => {
		switch (method) {
			case 'getrawtransaction':
				assert.deepEqual(params, [tx.getId(), 1]);
				return row as T;
			case 'getrawmempool':
				return ids as T;
			case 'getblockhash':
				assert.deepEqual(params, [pin.height]);
				return pin.hash as T;
			default:
				throw new Error('Unexpected recovery RPC: ' + method);
		}
	};
	return locateRecoveryTransaction({ rpc }, tx, tip, block);
}

describe('Recovery observations after a node outage', () => {
	it('requires both the original bytes and current mempool membership', async () => {
		assert.equal(await locate(bytes, [tx.getId()]), undefined);
		for (const ids of [[], [tip.hash], tx.getId(), null])
			await assert.rejects(locate(bytes, ids), /Missing recovery transaction/);
		await assert.rejects(
			locate(null, [tx.getId()]),
			/Missing recovery transaction/
		);
		await assert.rejects(
			locate({ ...bytes, confirmations: 1 }, [tx.getId()]),
			/Missing recovery transaction/
		);
	});
	it('rejects a different witness even with the original transaction ID', async () => {
		const changed = tx.clone();
		changed.setWitness(0, [Buffer.from([2])]);
		assert.equal(changed.getId(), tx.getId());
		for (const row of [bytes, included])
			await assert.rejects(
				locate({ ...row, hex: changed.toHex() }, [tx.getId()]),
				/Different recovery transaction/
			);
	});
	it('allows later inclusion but never drops a saved block or switches branches', async () => {
		assert.deepEqual(await locate(included), pin);
		assert.deepEqual(await locate(included, [], pin), pin);
		await assert.rejects(
			locate(bytes, [tx.getId()], pin),
			/Missing recovery transaction/
		);
		await assert.rejects(
			locate({ ...included, blockhash: tip.hash }),
			/Stale recovery transaction/
		);
		await assert.rejects(locate(included, [], tip), /Displaced transaction/);
	});
	it('rejects impossible confirmation depths after restart', async () => {
		for (const confirmations of [0, -1, 0.5, tip.height + 1, undefined])
			await assert.rejects(
				locate({ ...included, confirmations }),
				/Invalid recovery depth/
			);
	});
});

describe('Recovery blocks replaced during a joint outage', () => {
	const active = 'ef'.repeat(32);
	const competitor = '23'.repeat(32);
	const prevout = {
		txid: Buffer.from(tx.ins[0].hash).reverse().toString('hex'),
		vout: tx.ins[0].index
	};
	const close = { role: 'close' as const, block: pin, tx };
	const payout = { ...close, role: 'payout' as const };
	function replacement(
		id: string,
		coin = prevout,
		hash = active,
		best = tip.hash,
		spendHeight = pin.height
	): Parameters<typeof checkRecoveryBlock>[0] {
		const blockId = (height: number): string => {
			if (height === pin.height) return active;
			if (height === tip.height) return tip.hash;
			return height.toString(16).padStart(64, '0');
		};
		// The old and new branches share the block just before the pin.
		let height = tip.height;
		return {
			rpc: async <T>(method: string, params?: unknown[]): Promise<T> => {
				switch (method) {
					case 'getblockhash':
						return blockId(Number(params?.[0])) as T;
					case 'getblockheader':
						assert.deepEqual(params, [pin.hash]);
						return { ...pin, previousblockhash: blockId(pin.height - 1) } as T;
					case 'gettxspendingprevout':
						assert.deepEqual(params, [[prevout]]);
						return [prevout] as T;
					case 'getblock': {
						const current = height--;
						assert.deepEqual(params, [blockId(current), 2]);
						return {
							height: current,
							hash: current === pin.height ? hash : blockId(current),
							previousblockhash: blockId(current - 1),
							tx:
								current === spendHeight
									? [
											{ txid: tip.hash, vin: [{}] },
											{ txid: id, vin: [coin] }
									  ]
									: []
						} as T;
					}
					case 'getbestblockhash':
						return best as T;
					default:
						throw new Error('Unexpected recovery RPC: ' + method);
				}
			}
		};
	}
	it('keeps a recorded close and payout when the original branch extends', async () => {
		for (const saved of [close, payout])
			await checkRecoveryBlock(replacement(competitor), tip, {
				...saved,
				block: { ...pin, hash: active }
			});
	});
	it('never accepts the same transaction in a replacement block', async () => {
		await assert.rejects(
			checkRecoveryBlock(replacement(tx.getId()), tip, close),
			/Displaced close block/
		);
		await assert.rejects(
			checkRecoveryBlock(replacement(tx.getId()), tip, payout),
			/Displaced payout block/
		);
	});
	it('identifies the exact competing spend of a recorded output', async () => {
		for (const saved of [close, payout])
			await assert.rejects(
				checkRecoveryBlock(replacement(competitor), tip, saved),
				{
					message:
						'Competing ' + saved.role + ' spend at 2299 depth 2 ' + competitor
				}
			);
	});
	it('identifies a later spend of the delayed payout coin', async () => {
		await assert.rejects(
			checkRecoveryBlock(
				replacement(competitor, prevout, active, tip.hash, tip.height),
				tip,
				payout
			),
			{ message: 'Competing payout spend at 2300 depth 1 ' + competitor }
		);
	});
	it('distinguishes an unrelated prevout from a competing spend', async () => {
		for (const coin of [
			{ ...prevout, vout: 1 },
			{ ...prevout, txid: active }
		])
			await assert.rejects(
				checkRecoveryBlock(replacement(competitor, coin), tip, close),
				/Displaced close block/
			);
	});
	it('refuses a shorter chain, inconsistent replacement or changing tip', async () => {
		await assert.rejects(
			checkRecoveryBlock(
				{
					rpc: async () => {
						throw new Error('Old header unavailable');
					}
				},
				{ ...tip, height: pin.height - 1 },
				payout
			),
			/Old header unavailable/
		);
		await assert.rejects(
			checkRecoveryBlock(
				replacement(competitor, prevout, pin.hash),
				tip,
				close
			),
			/Inconsistent funding block/
		);
		await assert.rejects(
			checkRecoveryBlock(
				replacement(competitor, prevout, active, active),
				tip,
				close
			),
			/Changed recovery tip/
		);
	});
});
