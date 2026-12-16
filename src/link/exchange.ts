/**
 * One round trip on the custom message type: arm the listener for the
 * reply BEFORE sending, so a fast peer cannot answer into silence; release
 * the listener and the timer whichever way the wait ends. Shared by the JIT
 * and swap clients.
 */

import { message } from 'beignet/lightning';
import { ICustomMessage, IPeerLink } from './types';

export interface IExchangeParams<T> {
	peerHex: string;
	requestSubtype: number;
	requestPayload: Buffer;
	replySubtype: number;
	requestId: Buffer;
	decode: (payload: Buffer) => T;
	timeoutMs: number;
	timeoutMessage: string;
	signal?: AbortSignal;
	/** Construct a protocol-specific timeout error when needed. */
	timeoutError?: (message: string) => Error;
}

export function exchange<T extends { requestId: Buffer }>(
	link: IPeerLink,
	params: IExchangeParams<T>
): Promise<T> {
	const peerHex = params.peerHex.toLowerCase();
	return new Promise<T>((resolve, reject) => {
		params.signal?.throwIfAborted();
		let unsubscribe: () => void = () => undefined;
		const release = (): void => {
			clearTimeout(timer);
			params.signal?.removeEventListener('abort', onAbort);
			unsubscribe();
		};
		const onAbort = (): void => {
			release();
			reject(params.signal?.reason);
		};
		const timer = setTimeout(() => {
			release();
			reject(
				params.timeoutError?.(params.timeoutMessage) ??
					new Error(params.timeoutMessage)
			);
		}, params.timeoutMs);
		const onMessage = (msg: ICustomMessage): void => {
			if (msg.peerPubkey.toLowerCase() !== peerHex) return;
			if (msg.subtype !== params.replySubtype) return;
			if (msg.version !== message.BEIGNET_CUSTOM_PROTOCOL_VERSION) return;
			let decoded: T;
			try {
				decoded = params.decode(msg.payload);
			} catch {
				// Malformed; a well-formed reply may still follow.
				return;
			}
			if (!decoded.requestId.equals(params.requestId)) return;
			release();
			resolve(decoded);
		};
		try {
			params.signal?.addEventListener('abort', onAbort, { once: true });
			unsubscribe = link.onCustomMessage(onMessage);
			link.sendCustomMessage(
				peerHex,
				params.requestSubtype,
				params.requestPayload
			);
		} catch (err) {
			release();
			reject(err);
		}
	});
}
