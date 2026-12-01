import crypto from 'crypto';
import { message, swaps } from 'beignet/lightning';
import { IPeerLink } from '../link/types';
import { exchange } from '../link/exchange';
import { Sats, toSats } from '../types';
import { SwapError } from './types';

export function swapSats(value: Sats, field: string): bigint {
	let sats: bigint;
	try {
		sats = toSats(value, field);
	} catch (err) {
		throw new SwapError((err as Error).message, 'policy');
	}
	if (sats > 0xffffffffffffffffn) {
		throw new SwapError(`${field} exceeds the wire's uint64 range`, 'policy');
	}
	return sats;
}

export function swapFeeCeiling(amountSat: bigint, requested?: Sats): bigint {
	return requested === undefined
		? amountSat / 33n + 1_000n
		: swapSats(requested, 'maxTotalFeeSat');
}

export function swapTimeoutError(reason: string): SwapError {
	return new SwapError(reason, 'timeout');
}

export function checkReplyTimeout(timeoutMs: number): number {
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 0x7fffffff) {
		throw new SwapError(
			'reply timeout must be between 1 and 2147483647 milliseconds',
			'policy'
		);
	}
	return timeoutMs;
}

export async function requestSwapQuote(
	link: IPeerLink,
	peerHex: string,
	direction: swaps.SwapWireDirection,
	amountSat: bigint,
	timeoutMs: number
): Promise<swaps.ISwapQuote> {
	const requestId = crypto.randomBytes(8);
	const quote = await exchange(link, {
		peerHex,
		requestSubtype: message.BeignetCustomSubtype.SWAP_QUOTE_REQUEST,
		requestPayload: swaps.encodeSwapQuoteRequest({
			requestId,
			direction,
			amountSat
		}),
		replySubtype: message.BeignetCustomSubtype.SWAP_QUOTE,
		requestId,
		decode: swaps.decodeSwapQuote,
		timeoutMs: checkReplyTimeout(timeoutMs),
		timeoutMessage: 'provider did not answer the swap quote',
		timeoutError: swapTimeoutError
	});
	if (quote.direction !== direction) {
		throw new SwapError(
			'provider quoted a different swap direction',
			'ack_mismatch'
		);
	}
	if (quote.accepted && amountSat > 0n) {
		const invoiceSat =
			direction === swaps.SwapWireDirection.REVERSE
				? amountSat + quote.totalFeeSat
				: amountSat - quote.totalFeeSat;
		if (
			invoiceSat <= 0n ||
			quote.invoiceAmountMsat !== invoiceSat * 1000n ||
			quote.minerFeeSat > quote.totalFeeSat
		) {
			throw new SwapError(
				'quoted fee and invoice amount do not match the requested swap',
				'ack_mismatch'
			);
		}
	}
	return quote;
}
