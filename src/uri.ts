/**
 * Node URI parsing. The same `pubkey@host:port` form every Lightning
 * implementation prints, plus Beignet's WebSocket and Iroh pairing URIs.
 */

import { transport } from 'beignet/lightning';
import { assertPubkeyHex } from './types';

export interface INodeUri {
	/** 33-byte compressed public key, lowercase hex. */
	pubkeyHex: string;
	host: string;
	port: number;
	/** Set when the URI names a WebSocket endpoint rather than plain TCP. */
	webSocketUrl?: string;
	/** The endpoint identity and optional relay from a Beignet Iroh pairing URI. */
	iroh?: transport.IIrohAddress;
}

/**
 * Parse a node URI. Throws on a malformed pubkey, host or port so a bad
 * address fails before anything dials it.
 */
export function parseNodeUri(uri: string): INodeUri {
	const value = uri.trim();
	const parsed = transport.parsePeerUri(value);
	const out: INodeUri = {
		pubkeyHex: assertPubkeyHex(parsed.pubkey, 'node pubkey'),
		host: parsed.host,
		port: parsed.port
	};
	if (parsed.transport?.type === 'ws') {
		out.webSocketUrl = parsed.transport.url;
	} else if (parsed.transport?.type === 'iroh') {
		out.iroh = { endpointId: parsed.host };
		if (parsed.transport.relayUrl)
			out.iroh.relayUrl = parsed.transport.relayUrl;
	} else if (!/^\d+$/.test(value.slice(value.lastIndexOf(':') + 1))) {
		throw new Error('Invalid TCP port in node URI');
	}
	return out;
}

/** Format a node URI from its parts. */
export function formatNodeUri(
	pubkeyHex: string,
	host: string,
	port: number
): string {
	const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
	return `${pubkeyHex}@${h}:${port}`;
}
