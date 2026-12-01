/**
 * Claim and refund fees. Both are fixed-shape transactions (one P2WSH input
 * with a four- or three-item witness, one native-segwit output), so their
 * size is known once built; the fee is the rate times that size, with two
 * virtual bytes of padding for the signature's DER length varying between
 * builds.
 */

import * as bitcoin from 'bitcoinjs-lib';
import { ISwapClientPolicy, SwapError } from './types';

export interface IBuiltClaim {
	tx: bitcoin.Transaction;
	feeSat: bigint;
	feeRateSatPerVb: number;
}

const SIGNATURE_PAD_VBYTES = 2;

export function claimFeeForRate(
	build: (feeSat: bigint) => bitcoin.Transaction,
	feeRateSatPerVb: number,
	policy: ISwapClientPolicy
): IBuiltClaim {
	return feeForRate(build, feeRateSatPerVb, {
		maxFeeSat: policy.maxClaimFeeSat
	});
}

/** Build a spend at the rate, its absolute fee capped at `maxFeeSat`. */
export function feeForRate(
	build: (feeSat: bigint) => bitcoin.Transaction,
	feeRateSatPerVb: number,
	caps: { maxFeeSat: bigint }
): IBuiltClaim {
	if (!Number.isFinite(feeRateSatPerVb) || feeRateSatPerVb <= 0) {
		throw new SwapError('fee rate must be finite and positive', 'fee');
	}
	let probe: bitcoin.Transaction;
	try {
		// Size the spend with a minimal fee so a small, spendable output
		// is not rejected just because a larger probe would leave dust.
		probe = build(1n);
	} catch (err) {
		throw new SwapError(
			`swap spend does not build: ${
				err instanceof Error ? err.message : String(err)
			}`,
			'fee'
		);
	}
	const vsize = probe.virtualSize() + SIGNATURE_PAD_VBYTES;
	const estimated = Math.ceil(vsize * feeRateSatPerVb);
	const feeSat =
		estimated >= caps.maxFeeSat ? caps.maxFeeSat : BigInt(estimated);
	let tx: bitcoin.Transaction;
	try {
		tx = build(feeSat);
	} catch (err) {
		throw new SwapError(
			`swap spend does not build at ${feeSat} sat: ${
				err instanceof Error ? err.message : String(err)
			}`,
			'fee'
		);
	}
	return { tx, feeSat, feeRateSatPerVb: Number(feeSat) / tx.virtualSize() };
}

/** The next rate after an unconfirmed claim: the bump factor, and at least +1 sat/vB. */
export function bumpedFeeRate(
	previous: number,
	policy: ISwapClientPolicy
): number {
	return Math.max(previous * policy.bumpFactor, previous + 1);
}

/** BIP 125: a replacement pays at least the old fee plus its own size at 1 sat/vB. */
export function replacementFloor(
	previousFeeSat: bigint,
	vsize: number
): bigint {
	return previousFeeSat + BigInt(vsize);
}
