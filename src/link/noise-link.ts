/**
 * A standalone BOLT 8 link: roux dials the beignet node itself.
 *
 * Built on beignet's own `Peer` (Noise_XK handshake, BOLT 1 init, ping/pong,
 * message framing), so the bytes on the wire are the ones a beignet node
 * already accepts. No channel machinery is involved: this is a peer
 * connection that speaks exactly one application message type.
 *
 * Identity: pass a 32-byte `privateKey` to be a stable, recognisable peer
 * (a receiver can pair a payer it trusts by that key); omit it for a fresh
 * ephemeral identity per process. For a JIT receive the identity MUST be the
 * node that will accept the channel the LSP opens, because the LSP opens it
 * to whoever registered the intent; use `LndPeerLink` or `ClnPeerLink` for
 * those nodes, or this link from inside the node process that holds the key.
 */

import { transport } from 'beignet/lightning';
import type { INodeUri } from '../uri';
import { NoisePeer } from './noise-peer';
export type { INoisePeerLinkOptions } from './noise-peer';

export class NoisePeerLink extends NoisePeer {
	private irohEndpoint?: Promise<transport.IIrohEndpoint>;

	async connectNode(node: INodeUri): Promise<void> {
		const address = node.iroh;
		if (address) {
			await this.connectPeer(node.pubkeyHex, node.host, node.port, async () => {
				const endpoint = await this.getIrohEndpoint();
				if (this.closed) throw new Error('link is closed');
				return endpoint.connect(
					address,
					this.options.connectTimeoutMs ?? 15_000
				);
			});
		} else {
			await this.connectPeer(
				node.pubkeyHex,
				node.host,
				node.port,
				node.webSocketUrl
					? this.options.createSocket ??
							webSocketSocketFactory(node.webSocketUrl)
					: undefined
			);
		}
	}

	private getIrohEndpoint(): Promise<transport.IIrohEndpoint> {
		if (!this.irohEndpoint) {
			const options = this.options.iroh;
			this.irohEndpoint = (async (): Promise<transport.IIrohEndpoint> => {
				const factory =
					options?.factory ??
					(await import('beignet/lightning/iroh-node')).createNodeIrohEndpoint;
				return factory({
					secretKey: transport.deriveIrohSecretKey(this.privateKey),
					discovery: options?.discovery ?? false,
					relays: options?.relays
				});
			})().catch((error) => {
				this.irohEndpoint = undefined;
				throw error;
			});
		}
		return this.irohEndpoint;
	}

	override async close(): Promise<void> {
		await super.close();
		const endpoint = await this.irohEndpoint?.catch(() => undefined);
		await endpoint?.close();
		this.irohEndpoint = undefined;
	}
}

/**
 * A socket factory for a `pubkey@ws://host:port` peer, using beignet's own
 * RFC-cased Node WebSocket client so the handshake matches what beignet's
 * (and CLN's) listeners expect.
 */
export function webSocketSocketFactory(
	url: string
): (host: string, port: number) => Promise<transport.IDuplexTransport> {
	return async (): Promise<transport.IDuplexTransport> =>
		transport.connectWebSocket(url, {
			webSocketImpl:
				transport.NodeWebSocket as unknown as transport.WebSocketConstructor
		});
}
