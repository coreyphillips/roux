/// <reference lib="dom" />

import { isPrivate } from '@bitcoinerlab/secp256k1';
import { gcmsiv } from '@noble/ciphers/aes';
import { concatBytes } from '@noble/ciphers/utils';
import type { IWalletDataStorage } from '../storage';
import type { RouxNetwork } from '../types';

const SLOT = 'roux:browser-vault';
const FORMAT = 'roux-vault-v1:';
const utf8 = new TextEncoder();
const aad = utf8.encode(FORMAT);

export interface IBrowserVaultOptions {
	passphrase: string;
	network: RouxNetwork;
	/** Compressed Lightning public keys in hex. */
	nodeId: string;
	provider: string;
}

export class BrowserVaultError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'BrowserVaultError';
	}
}

interface ILease {
	check(): void;
	release(): Promise<void>;
}

/** Hold the exclusive Web Lock until the caller has stopped the swap engine. */
async function acquire(): Promise<ILease> {
	if (!globalThis.navigator?.locks || !globalThis.crypto?.subtle) {
		throw new BrowserVaultError(
			'Use a browser with Web Locks and Web Crypto on HTTPS or localhost.'
		);
	}
	let release!: () => void;
	const hold = new Promise<void>((done) => {
		release = done;
	});
	return new Promise<ILease>((resolve, reject) => {
		let held = false;
		const request = navigator.locks
			.request(SLOT, { mode: 'exclusive', ifAvailable: true }, (lock) => {
				if (!lock)
					throw new BrowserVaultError(
						'The vault is open in another tab. Close it before continuing.'
					);
				held = true;
				resolve({
					check(): void {
						if (!held)
							throw new BrowserVaultError(
								'Lost the vault lock. Close this tab and reopen the vault.'
							);
					},
					release(): Promise<void> {
						held = false;
						release();
						return request;
					}
				});
				return hold;
			})
			.catch((error) => {
				held = false;
				reject(
					error instanceof BrowserVaultError
						? error
						: new BrowserVaultError('Could not lock browser storage.')
				);
			});
	});
}

function read(): string | null {
	try {
		return localStorage.getItem(SLOT);
	} catch {
		throw new BrowserVaultError(
			'Browser storage is unavailable. Allow site storage to access the vault.'
		);
	}
}

function checkSlot(lease: ILease, expected: string | null): void {
	lease.check();
	if (read() !== expected) {
		throw new BrowserVaultError(
			'The stored vault changed. Stop and check your latest backup before continuing.'
		);
	}
}

function write(lease: ILease, expected: string | null, next: string): void {
	checkSlot(lease, expected);
	try {
		localStorage.setItem(SLOT, next);
	} catch {
		throw new BrowserVaultError(
			'Could not save the vault. Check available space and keep your site data.'
		);
	}
	checkSlot(lease, next);
}

function encode(bytes: Uint8Array): string {
	let binary = '';
	// An entire ledger can exceed the browser's argument limit.
	for (let i = 0; i < bytes.length; i += 16384) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
	}
	return btoa(binary);
}

function decode(text: string): Uint8Array {
	const binary = atob(text);
	const result = new Uint8Array(binary.length);
	for (let i = 0; i < result.length; i++) result[i] = binary.charCodeAt(i);
	return result;
}

async function derive(
	passphrase: string,
	salt: Uint8Array
): Promise<Uint8Array> {
	const input = utf8.encode(passphrase);
	try {
		const material = await crypto.subtle.importKey(
			'raw',
			input,
			'PBKDF2',
			false,
			['deriveBits']
		);
		return new Uint8Array(
			await crypto.subtle.deriveBits(
				{ name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' },
				material,
				256
			)
		);
	} finally {
		input.fill(0);
	}
}

type Rows = Record<string, string>;
interface IContents {
	binding: string;
	peer: Uint8Array;
	rows: Rows;
}

interface ISession extends IContents {
	lease: ILease;
	key: Uint8Array;
	salt: Uint8Array;
	raw: string;
}

// v1: prefix followed by base64(salt[16] | nonce[12] | ciphertext | tag[16]).
// The encrypted, authenticated payload includes the wallet binding and peer key.
function seal(key: Uint8Array, salt: Uint8Array, data: IContents): string {
	const nonce = crypto.getRandomValues(new Uint8Array(12));
	const bytes = utf8.encode(
		JSON.stringify({
			binding: data.binding,
			peer: encode(data.peer),
			rows: data.rows
		})
	);
	try {
		const ciphertext = gcmsiv(key, nonce, aad).encrypt(bytes);
		return FORMAT + encode(concatBytes(salt, nonce, ciphertext));
	} finally {
		bytes.fill(0);
	}
}

function unpack(raw: string): Uint8Array {
	if (typeof raw === 'string' && raw.startsWith(FORMAT)) {
		try {
			const encoded = raw.slice(FORMAT.length);
			const bytes = decode(encoded);
			if (bytes.length > 44 && encode(bytes) === encoded) return bytes;
		} catch {
			/* not a base64 payload */
		}
	}
	throw new BrowserVaultError(
		'Invalid vault format. Check the backup and application version.'
	);
}

function unseal(
	key: Uint8Array,
	bytes: Uint8Array,
	binding: string
): IContents {
	let plain: Uint8Array | undefined;
	try {
		plain = gcmsiv(key, bytes.subarray(16, 28), aad).decrypt(
			bytes.subarray(28)
		);
		const data = JSON.parse(
			new TextDecoder('utf-8', { fatal: true }).decode(plain)
		);
		if (data.binding !== binding) {
			throw new BrowserVaultError(
				'Use the original network, Lightning node and provider for this vault.'
			);
		}
		const peer = decode(data.peer);
		const rows = data.rows;
		if (
			!isPrivate(peer) ||
			!rows ||
			typeof rows !== 'object' ||
			Array.isArray(rows) ||
			!Object.values(rows).every((value) => typeof value === 'string')
		) {
			throw new BrowserVaultError('Invalid vault contents. Check the backup.');
		}
		return { binding, peer, rows };
	} catch (error) {
		if (error instanceof BrowserVaultError) throw error;
		throw new BrowserVaultError(
			'Incorrect passphrase or damaged vault. Check the passphrase and backup.'
		);
	} finally {
		plain?.fill(0);
	}
}

function fresh(binding: string): IContents {
	const peer = new Uint8Array(32);
	do {
		crypto.getRandomValues(peer);
	} while (!isPrivate(peer));
	return { binding, peer, rows: {} };
}

/**
 * One encrypted ledger per origin. Opening is asynchronous, but each store
 * mutation replaces the entire encrypted value before returning to Roux.
 * Export a fresh backup after creating swaps. Site data can be cleared.
 */
export class BrowserVault implements IWalletDataStorage {
	#session?: ISession;

	private constructor(session: ISession) {
		this.#session = session;
	}

	static exists(): boolean {
		return read() !== null;
	}

	/** Copy the encrypted bytes without requiring a successful unlock. */
	static exportBackup(): string {
		const raw = read();
		if (raw === null)
			throw new BrowserVaultError('No vault found in this browser.');
		return raw;
	}

	static create(options: IBrowserVaultOptions): Promise<BrowserVault> {
		return BrowserVault.unlock(options, 'create');
	}

	static open(options: IBrowserVaultOptions): Promise<BrowserVault> {
		return BrowserVault.unlock(options, 'open');
	}

	/** Authenticate a backup and install it only in an empty browser slot. */
	static restore(
		options: IBrowserVaultOptions,
		backup: string
	): Promise<BrowserVault> {
		return BrowserVault.unlock(options, 'restore', backup);
	}

	private static async unlock(
		{ passphrase, network, nodeId, provider }: IBrowserVaultOptions,
		mode: 'create' | 'open' | 'restore',
		backup?: string
	): Promise<BrowserVault> {
		if (typeof passphrase !== 'string' || passphrase.trim().length < 12) {
			throw new BrowserVaultError(
				'Use a vault passphrase of at least 12 characters.'
			);
		}
		const pubkey = /^0[23][0-9a-f]{64}$/i;
		if (
			!['mainnet', 'testnet', 'regtest', 'signet'].includes(network) ||
			!pubkey.test(nodeId) ||
			!pubkey.test(provider)
		) {
			throw new BrowserVaultError(
				'Check the network and both Lightning public keys.'
			);
		}
		const binding = [
			network,
			nodeId.toLowerCase(),
			provider.toLowerCase()
		].join(':');
		const lease = await acquire();
		let key: Uint8Array | undefined;
		try {
			const saved = read();
			if (mode !== 'open' && saved !== null) {
				throw new BrowserVaultError(
					'A vault already exists. Unlock it or restore in an empty browser profile.'
				);
			}
			if (mode === 'open' && saved === null) {
				throw new BrowserVaultError(
					'No vault found. Use the original browser profile or restore a backup.'
				);
			}
			const source = mode === 'open' ? saved! : backup?.trim() ?? '';
			const bytes = mode === 'create' ? undefined : unpack(source);
			const salt = bytes
				? bytes.slice(0, 16)
				: crypto.getRandomValues(new Uint8Array(16));
			key = await derive(passphrase, salt);
			checkSlot(lease, saved);
			const contents = bytes ? unseal(key, bytes, binding) : fresh(binding);
			const raw = bytes ? source : seal(key, salt, contents);
			if (saved === null) write(lease, null, raw);
			return new BrowserVault({ ...contents, key, salt, raw, lease });
		} catch (error) {
			key?.fill(0);
			await lease.release();
			if (error instanceof BrowserVaultError) throw error;
			throw new BrowserVaultError(
				'Could not unlock the vault. Check browser storage and cryptography support.'
			);
		}
	}

	#active(): ISession {
		const session = this.#session;
		if (!session) throw new BrowserVaultError('The vault is locked.');
		checkSlot(session.lease, session.raw);
		return session;
	}

	peerKey(): Uint8Array {
		return this.#active().peer.slice();
	}

	loadWalletData(key: string): string | null {
		const { rows } = this.#active();
		return Object.prototype.hasOwnProperty.call(rows, key) ? rows[key] : null;
	}

	saveWalletData(key: string, value: string): void {
		const session = this.#active();
		if (typeof key !== 'string' || typeof value !== 'string') {
			throw new BrowserVaultError(
				'Wallet data must use string keys and values.'
			);
		}
		const rows = { ...session.rows, [key]: value };
		const raw = seal(session.key, session.salt, {
			binding: session.binding,
			peer: session.peer,
			rows
		});
		write(session.lease, session.raw, raw);
		session.raw = raw;
		session.rows = rows;
	}

	exportBackup(): string {
		return this.#active().raw;
	}

	/** Close the wallet client first so its final writes can complete. */
	async close(): Promise<void> {
		const session = this.#session;
		if (!session) return;
		this.#session = undefined;
		session.key.fill(0);
		session.peer.fill(0);
		await session.lease.release();
	}
}
