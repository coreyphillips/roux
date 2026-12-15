import crypto from 'crypto';
import {
	crypto as lnCrypto,
	directFunding,
	features,
	message,
	transport
} from 'beignet/lightning';
import { RouxLog, RouxNetwork, noopLog, toBeignetNetwork } from '../types';
import { ICustomMessage, IPeerLink, deliverIsolated } from './types';

export interface INoisePeerLinkOptions {
	network: RouxNetwork;
	/** 32-byte secp256k1 private key. Omitted: a random ephemeral identity. */
	privateKey?: Buffer;
	/**
	 * Custom socket factory for TCP and WebSocket addresses, for example
	 * over a SOCKS5 proxy. Iroh addresses use the Iroh endpoint.
	 */
	createSocket?: (
		host: string,
		port: number
	) => Promise<transport.IDuplexTransport>;
	/** Applied only to Iroh URIs. Discovery defaults off for private pairing links. */
	iroh?: {
		factory?: transport.IrohEndpointFactory;
		relays?: string[];
		discovery?: boolean;
	};
	/** TCP connect timeout (default 15 s). */
	connectTimeoutMs?: number;
	/** Noise handshake plus init exchange timeout (default 30 s). */
	handshakeTimeoutMs?: number;
	log?: RouxLog;
}

export class NoisePeer implements IPeerLink {
	protected readonly privateKey: Buffer;
	private readonly nodeId: string;
	private readonly chainHash: Buffer;
	private readonly peers = new Map<string, transport.Peer>();
	/** Dials in flight, so two concurrent connects share one handshake. */
	private readonly dialing = new Map<string, Promise<void>>();
	private readonly listeners = new Set<(msg: ICustomMessage) => void>();
	private readonly log: RouxLog;
	protected closed = false;

	constructor(protected readonly options: INoisePeerLinkOptions) {
		if (options.privateKey !== undefined && options.privateKey.length !== 32) {
			throw new Error('privateKey must be 32 bytes');
		}
		this.privateKey = options.privateKey ?? crypto.randomBytes(32);
		this.nodeId = lnCrypto.getPublicKey(this.privateKey).toString('hex');
		this.chainHash = directFunding.chainHashForNetwork(
			toBeignetNetwork(options.network)
		);
		this.log = options.log ?? noopLog;
	}

	nodeIdHex(): string {
		return this.nodeId;
	}

	isPeerConnected(peerPubkeyHex: string): boolean {
		return this.peers.get(peerPubkeyHex.toLowerCase())?.getState() === 'ready';
	}

	connectedPeers(): string[] {
		return [...this.peers.entries()]
			.filter(([, p]) => p.getState() === 'ready')
			.map(([hex]) => hex);
	}

	async connectPeer(
		peerPubkeyHex: string,
		host: string,
		port: number,
		timeoutOrSocket?: number | INoisePeerLinkOptions['createSocket']
	): Promise<void> {
		if (this.closed) throw new Error('link is closed');
		const hex = peerPubkeyHex.toLowerCase();
		if (this.isPeerConnected(hex)) return;
		const inFlight = this.dialing.get(hex);
		if (inFlight) return inFlight;

		const peer = new transport.Peer({
			localPrivateKey: this.privateKey,
			remotePublicKey: Buffer.from(hex, 'hex'),
			host,
			port,
			// No channel features: roux opens no channels. An empty init is
			// what BOLT 1 says a peer that speaks only optional things sends.
			localFeatures: features.FeatureFlags.empty(),
			networks: [this.chainHash],
			createSocket:
				typeof timeoutOrSocket === 'function'
					? timeoutOrSocket
					: this.options.createSocket,
			connectTimeout:
				typeof timeoutOrSocket === 'number'
					? timeoutOrSocket
					: this.options.connectTimeoutMs,
			handshakeTimeout: this.options.handshakeTimeoutMs
		});
		peer.on('message', (type: number, payload: Buffer) =>
			this.dispatch(hex, type, payload)
		);
		peer.on('error', (err: Error) => {
			this.log('peer_error', { pubkey: hex, error: err.message });
		});
		peer.on('close', () => {
			if (this.peers.get(hex) === peer) this.peers.delete(hex);
			this.log('peer_closed', { pubkey: hex });
		});

		this.peers.set(hex, peer);
		const dial = (async (): Promise<void> => {
			try {
				await peer.connect();
				if (this.closed || this.peers.get(hex) !== peer)
					throw new Error('peer disconnected during dial');
				this.log('peer_connected', { pubkey: hex, host, port });
			} catch (err) {
				if (this.peers.get(hex) === peer) this.peers.delete(hex);
				throw err;
			} finally {
				this.dialing.delete(hex);
			}
		})();
		this.dialing.set(hex, dial);
		return dial;
	}

	sendCustomMessage(
		peerPubkeyHex: string,
		subtype: number,
		payload: Buffer
	): void {
		const peer = this.peers.get(peerPubkeyHex.toLowerCase());
		if (!peer || peer.getState() !== 'ready') {
			throw new Error(`Not connected to peer ${peerPubkeyHex}`);
		}
		peer.sendMessage(
			message.BEIGNET_CUSTOM_MESSAGE_TYPE,
			message.encodeCustomMessage(subtype, payload)
		);
	}

	onCustomMessage(cb: (msg: ICustomMessage) => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	disconnectPeer(peerPubkeyHex: string): void {
		const hex = peerPubkeyHex.toLowerCase();
		const peer = this.peers.get(hex);
		this.peers.delete(hex);
		peer?.disconnect();
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const [hex, peer] of this.peers) {
			this.peers.delete(hex);
			peer.disconnect();
		}
		this.listeners.clear();
	}

	// ─────────────── Internals ───────────────

	private dispatch(peerHex: string, type: number, payload: Buffer): void {
		if (type !== message.BEIGNET_CUSTOM_MESSAGE_TYPE) return;
		let decoded: message.ICustomMessage;
		try {
			decoded = message.decodeCustomMessage(payload);
		} catch (err) {
			// The node's rule: an undecodable envelope is logged and dropped
			// without disconnecting the peer.
			this.log('custom_message_decode_failed', {
				pubkey: peerHex,
				error: err instanceof Error ? err.message : String(err)
			});
			return;
		}
		deliverIsolated(
			this.listeners,
			{
				peerPubkey: peerHex,
				version: decoded.version,
				subtype: decoded.subtype,
				payload: decoded.payload
			},
			(err) =>
				this.log('listener_failed', {
					pubkey: peerHex,
					subtype: decoded.subtype,
					error: err instanceof Error ? err.message : String(err)
				})
		);
	}
}
