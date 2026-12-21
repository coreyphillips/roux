import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { locateRecoveryTransaction } from '../wire/lnd-scb/exit-chain';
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
