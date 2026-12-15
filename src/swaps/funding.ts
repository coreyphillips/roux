/** Recovery of an output already spent while the client was offline. */

import * as bitcoin from 'bitcoinjs-lib';
import type { ISwapChain } from './types';

/**
 * A history entry or peer hint alone cannot prove funding. Verify the
 * contract, value, outpoint and spending transaction against the chain.
 * The caller must still classify the spend and verify the witness.
 * Undefined means spender details are unavailable. Null rejects a mismatch.
 */
export async function verifySpentFunding(params: {
	txidHex: string;
	tx: bitcoin.Transaction;
	vout: number;
	outputScript: Buffer;
	onchainAmountSat: bigint;
	chain: ISwapChain;
}): Promise<{ valueSat: bigint; spender: string } | null | undefined> {
	const { txidHex, tx, vout, outputScript, chain } = params;
	const output = tx.outs[vout];
	if (
		tx.getId() !== txidHex ||
		!output?.script.equals(outputScript) ||
		BigInt(output.value) < params.onchainAmountSat
	)
		return null;
	const spender = await chain.findSpender?.(txidHex, vout, outputScript);
	if (!spender) return undefined;
	const bytes = await chain.getTransaction(spender);
	if (!bytes) return undefined;
	const spend = bitcoin.Transaction.fromBuffer(bytes);
	if (
		spend.getId() !== spender ||
		!spend.ins.some((i) => i.index === vout && i.hash.equals(tx.getHash()))
	)
		return null;
	return { valueSat: BigInt(output.value), spender };
}
