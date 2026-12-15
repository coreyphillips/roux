import { transport } from 'beignet/lightning';
import { NoisePeer, INoisePeerLinkOptions } from '../link/noise-peer';
import type { INodeUri } from '../uri';

export interface IBrowserPeerLinkOptions
	extends Pick<
		INoisePeerLinkOptions,
		'network' | 'log' | 'connectTimeoutMs' | 'handshakeTimeoutMs'
	> {
	privateKey?: Uint8Array;
}

/** One ephemeral, dial-only relay endpoint per BOLT 8 connection. */
async function dialIroh(
	endpointId: string,
	relay: string,
	timeout: number
): Promise<transport.IDuplexTransport> {
	const { Endpoint, EndpointAddr } = await import('@daviroo/iroh-web');
	const endpoint = await Endpoint.bind({ relayUrls: [relay] });
	const close = (): void => {
		void endpoint.close().catch(() => undefined);
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const connect = async (): Promise<transport.IDuplexTransport> => {
			const conn = await endpoint.connect(
				new EndpointAddr(endpointId, [relay]),
				transport.IROH_ALPN
			);
			const bi = await conn.openBi();
			const reader = bi.readable.getReader();
			const writer = bi.writable.getWriter();
			let pending = new Uint8Array();
			const closed = conn.closed.then(close);
			return new transport.IrohTransport({
				async read(limit): Promise<Uint8Array> {
					while (!pending.length) {
						const next = await reader.read();
						if (next.done) return new Uint8Array();
						pending = next.value;
					}
					const chunk = pending.subarray(0, limit);
					pending = pending.subarray(limit);
					return chunk;
				},
				async writeAll(bytes): Promise<void> {
					await writer.write(Uint8Array.from(bytes));
				},
				close: () => conn.close(),
				closed: () => closed,
				diagnostics: () => ({ endpointId, path: 'relay' })
			});
		};
		return await Promise.race([
			connect(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error('Iroh relay connection timed out')),
					timeout
				);
			})
		]);
	} catch (err) {
		close();
		throw err;
	} finally {
		clearTimeout(timer);
	}
}

export class BrowserPeerLink extends NoisePeer {
	constructor({
		network,
		privateKey,
		log,
		connectTimeoutMs,
		handshakeTimeoutMs
	}: IBrowserPeerLinkOptions) {
		super({
			network,
			privateKey: privateKey && Buffer.from(privateKey),
			log,
			connectTimeoutMs,
			handshakeTimeoutMs,
			createSocket: async () => {
				throw new Error('Use connectNode with a secure WebSocket or Iroh URI.');
			}
		});
	}

	async connectNode({
		pubkeyHex,
		host,
		port,
		iroh,
		webSocketUrl
	}: INodeUri): Promise<void> {
		if (iroh?.relayUrl) {
			const relay = new URL(iroh.relayUrl);
			if (
				relay.protocol !== 'https:' ||
				relay.username ||
				relay.password ||
				relay.hash
			)
				throw new Error('An HTTPS relay is required.');
			return this.connectPeer(pubkeyHex, host, port, () =>
				dialIroh(
					iroh.endpointId,
					relay.href,
					this.options.connectTimeoutMs ?? 20000
				)
			);
		}
		if (webSocketUrl) {
			const url = new URL(webSocketUrl);
			const local =
				this.options.network === 'regtest' &&
				url.protocol === 'ws:' &&
				['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
			if (
				(url.protocol === 'wss:' || local) &&
				!url.username &&
				!url.password &&
				!url.hash
			)
				return this.connectPeer(pubkeyHex, host, port, () =>
					transport.connectWebSocket(url.href)
				);
		}
		throw new Error(
			'Use a wss:// provider or an Iroh pairing URI with an HTTPS relay.'
		);
	}
}
