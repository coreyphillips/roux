/**
 * A link that rides Core Lightning's own connection to the beignet node.
 *
 * CLN sends arbitrary custom messages with `sendcustommsg` and reports the
 * ones it receives as the `custommsg` notification. Both are exposed by
 * clnrest: the RPC over HTTPS with a rune, the notifications over its
 * Socket.IO stream (`/socket.io/`, the rune in the handshake header; see
 * cln-socketio.ts). The beignet node then sees your CLN identity, so a JIT
 * channel it opens lands on CLN.
 *
 * CLN, like LND, cannot settle an HTLC short of the onion amount: a JIT
 * intent from this link must leave `acceptsSkimmedFee` false and needs a
 * zero-fee LSP. See jit/client.ts.
 *
 * The notification transport is pluggable (`notifications`) for an older
 * clnrest, a plugin of your own, or a test. The default needs the `ws`
 * package, an optional peer dependency, because Node's built-in WebSocket
 * cannot send the rune header clnrest authenticates with.
 */

import { message } from 'beignet/lightning';
import { RouxLog, noopLog } from '../types';
import { ICustomMessage, IPeerLink, deliverIsolated } from './types';
import { IHttpEndpoint, requestJson } from './http';
import { clnSocketIoNotifications } from './cln-socketio';

/** A source of CLN notification objects, e.g. `{ custommsg: {...} }`. */
export type ClnNotificationSource = (
	onEvent: (event: Record<string, unknown>) => void,
	onClose: (err?: unknown) => void
) => {
	close(): void;
	/**
	 * Resolves once the stream is attached to the node's notifications. A
	 * clnrest broadcast reaches only sockets already joined, so `open()`
	 * waits for this before the first message is sent (otherwise the reply
	 * to a message sent milliseconds after subscribing is lost).
	 */
	ready?: Promise<void>;
};

export interface IClnPeerLinkOptions {
	host: string;
	/** clnrest port (default 3010). */
	port?: number;
	/** A rune permitting getinfo, listpeers, connect and sendcustommsg. */
	rune: string;
	https?: boolean;
	ca?: IHttpEndpoint['ca'];
	rejectUnauthorized?: boolean;
	/** Override the WebSocket notification transport. */
	notifications?: ClnNotificationSource;
	/** How often the connected-peer cache is refreshed (default 10 s). */
	peerRefreshMs?: number;
	/** Pause before re-opening a dropped notification stream (default 2 s). */
	resubscribeDelayMs?: number;
	/** How long open() waits for the notification stream to attach (default 5 s). */
	notificationReadyMs?: number;
	log?: RouxLog;
}

export class ClnPeerLink implements IPeerLink {
	private readonly ep: IHttpEndpoint;
	private readonly log: RouxLog;
	private readonly listeners = new Set<(msg: ICustomMessage) => void>();
	private readonly connected = new Set<string>();
	private nodeId: string | null = null;
	private stream: { close(): void } | null = null;
	private refreshTimer: NodeJS.Timeout | null = null;
	private opening: Promise<void> | null = null;
	private readonly shutdown = new AbortController();
	private resubscribeTimer?: NodeJS.Timeout;

	constructor(private readonly options: IClnPeerLinkOptions) {
		this.ep = {
			host: options.host,
			signal: this.shutdown.signal,
			port: options.port ?? 3010,
			https: options.https,
			ca: options.ca,
			rejectUnauthorized: options.rejectUnauthorized,
			headers: { Rune: options.rune }
		};
		this.log = options.log ?? noopLog;
	}

	/** Read the node identity without opening the peer notification stream. */
	async readNodeId(): Promise<string> {
		const info = await this.rpc<{ id: string }>('getinfo', {});
		return info.id.toLowerCase();
	}

	async open(): Promise<void> {
		this.shutdown.signal.throwIfAborted();
		if (this.opening) return this.opening;
		if (this.nodeId) return;
		this.opening = (async (): Promise<void> => {
			const nodeId = await this.readNodeId();
			await this.refreshPeers();
			this.shutdown.signal.throwIfAborted();
			await this.subscribe();
			this.shutdown.signal.throwIfAborted();
			if (!this.stream)
				throw new Error('CLN notification stream closed during setup');
			const every = this.options.peerRefreshMs ?? 10_000;
			this.refreshTimer = setInterval(() => {
				void this.refreshPeers().catch((err) =>
					this.log('cln_peer_refresh_failed', { error: String(err) })
				);
			}, every);
			this.refreshTimer.unref?.();
			this.nodeId = nodeId;
		})();
		try {
			await this.opening;
		} catch (err) {
			this.connected.clear();
			throw err;
		} finally {
			this.opening = null;
		}
	}

	nodeIdHex(): string {
		if (!this.nodeId) throw new Error('ClnPeerLink.open() has not completed');
		return this.nodeId;
	}

	isPeerConnected(peerPubkeyHex: string): boolean {
		return this.connected.has(peerPubkeyHex.toLowerCase());
	}

	async connectPeer(
		peerPubkeyHex: string,
		host: string,
		port: number
	): Promise<void> {
		await this.open();
		const hex = peerPubkeyHex.toLowerCase();
		await this.rpc('connect', { id: hex, host, port });
		await this.refreshPeers();
		if (!this.connected.has(hex)) {
			throw new Error(`CLN did not report ${hex} as connected after the dial`);
		}
	}

	sendCustomMessage(
		peerPubkeyHex: string,
		subtype: number,
		payload: Buffer
	): void {
		const hex = peerPubkeyHex.toLowerCase();
		if (!this.connected.has(hex)) {
			throw new Error(`Not connected to peer ${hex}`);
		}
		const envelope = message.encodeCustomMessage(subtype, payload);
		const typeBytes = Buffer.alloc(2);
		typeBytes.writeUInt16BE(message.BEIGNET_CUSTOM_MESSAGE_TYPE, 0);
		// Synchronous seam, detached call, logged failure: see LndPeerLink.
		void this.rpc('sendcustommsg', {
			node_id: hex,
			msg: Buffer.concat([typeBytes, envelope]).toString('hex')
		}).catch((err) =>
			this.log('cln_send_failed', { pubkey: hex, subtype, error: String(err) })
		);
	}

	onCustomMessage(cb: (msg: ICustomMessage) => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	async close(): Promise<void> {
		if (this.shutdown.signal.aborted) return;
		this.shutdown.abort(new Error('link is closed'));
		clearTimeout(this.resubscribeTimer);
		this.resubscribeTimer = undefined;
		this.nodeId = null;
		this.connected.clear();
		if (this.refreshTimer) clearInterval(this.refreshTimer);
		this.refreshTimer = null;
		this.stream?.close();
		this.stream = null;
		this.listeners.clear();
	}

	// ─────────────── Internals ───────────────

	private rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
		return requestJson<T>(this.ep, 'POST', `/v1/${method}`, params);
	}

	private async refreshPeers(): Promise<void> {
		const res = await this.rpc<{
			peers?: Array<{ id: string; connected: boolean }>;
		}>('listpeers', {});
		this.shutdown.signal.throwIfAborted();
		this.connected.clear();
		for (const p of res.peers ?? []) {
			if (p.connected) this.connected.add(p.id.toLowerCase());
		}
	}

	private scheduleSubscription(): void {
		if (this.shutdown.signal.aborted || this.resubscribeTimer) return;
		this.resubscribeTimer = setTimeout(() => {
			this.resubscribeTimer = undefined;
			this.subscribe().catch((err) => {
				if (this.shutdown.signal.aborted) return;
				this.log('cln_notifications_not_ready', { error: String(err) });
				this.scheduleSubscription();
			});
		}, this.options.resubscribeDelayMs ?? 2_000);
		this.resubscribeTimer.unref?.();
	}

	private async subscribe(): Promise<void> {
		this.shutdown.signal.throwIfAborted();
		const source = this.options.notifications ?? this.defaultNotifications();
		let detached = false;
		let cancelWait: (() => void) | undefined;
		const stream = source(
			(event) => {
				if (!detached && !this.shutdown.signal.aborted) this.onEvent(event);
			},
			(err) => {
				if (detached) return;
				detached = true;
				cancelWait?.();
				this.stream = null;
				if (err) this.log('cln_notifications_closed', { error: String(err) });
				// During startup the owner of open() can retry. Once open, keep
				// the live link subscribed across a transport disconnect.
				if (this.nodeId) this.scheduleSubscription();
			}
		);
		let closed = false;
		const close = (): void => {
			if (closed) return;
			closed = true;
			detached = true;
			cancelWait?.();
			stream.close();
		};
		if (detached || this.shutdown.signal.aborted) {
			close();
			throw new Error('CLN notification stream closed during setup');
		}
		this.stream = { close };
		if (!stream.ready) return;
		const patience = this.options.notificationReadyMs ?? 5_000;
		let timer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				stream.ready,
				new Promise<never>((_, reject) => {
					cancelWait = (): void =>
						reject(new Error('CLN notification stream closed during setup'));
					timer = setTimeout(
						() =>
							reject(
								new Error(
									`CLN notifications were not ready within ${patience} ms`
								)
							),
						patience
					);
				})
			]);
			if (detached)
				throw new Error('CLN notification stream closed during setup');
		} catch (err) {
			this.stream = null;
			close();
			throw err;
		} finally {
			clearTimeout(timer);
			cancelWait = undefined;
		}
	}

	private defaultNotifications(): ClnNotificationSource {
		// clnrest's stream is Socket.IO at /socket.io/ (cln-socketio.ts).
		return clnSocketIoNotifications({
			host: this.ep.host,
			port: this.ep.port,
			rune: this.options.rune,
			https: this.ep.https,
			ca: this.options.ca,
			rejectUnauthorized: this.options.rejectUnauthorized
		});
	}

	private onEvent(event: Record<string, unknown>): void {
		const body = event.custommsg as
			| { peer_id?: string; payload?: string }
			| undefined;
		if (!body?.peer_id || !body.payload) return;
		const raw = Buffer.from(body.payload, 'hex');
		if (
			raw.length < 2 ||
			raw.readUInt16BE(0) !== message.BEIGNET_CUSTOM_MESSAGE_TYPE
		)
			return;
		const peerHex = body.peer_id.toLowerCase();
		let decoded: message.ICustomMessage;
		try {
			decoded = message.decodeCustomMessage(raw.subarray(2));
		} catch (err) {
			this.log('custom_message_decode_failed', {
				pubkey: peerHex,
				error: String(err)
			});
			return;
		}
		this.connected.add(peerHex);
		deliverIsolated(
			this.listeners,
			{
				peerPubkey: peerHex,
				version: decoded.version,
				subtype: decoded.subtype,
				payload: decoded.payload
			},
			(err) =>
				this.log('listener_failed', { pubkey: peerHex, error: String(err) })
		);
	}
}
