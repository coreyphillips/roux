/**
 * Each direction has one ledger in the host's wallet storage. Legacy records
 * contain private keys. Derived records keep the public derivation reference
 * and still contain wallet activity and payment receipts. Back up the ledger
 * and its secret provider together.
 */

import { IWalletDataStorage } from '../storage';
import { isSwapSecretRef } from './secrets';
import { IReverseSwapRecord, ISubmarineSwapRecord, SwapError } from './types';

export const REVERSE_SWAP_STORAGE_KEY = 'swaps:reverse';
export const SUBMARINE_SWAP_STORAGE_KEY = 'swaps:submarine';

/**
 * Keep existing ledgers at version 1 until the first derived record is written.
 * Older clients then refuse version 2 before attempting to use a missing key.
 * Inline and derived records can coexist in the same version 2 ledger.
 */
interface IDocument<T> {
	version: 1 | 2;
	swaps: Record<string, T>;
}

interface ISwapRecordLike {
	swapIdHex: string;
	paymentHashHex: string;
	secrets?: { provider: string; idHex: string };
}

export class SwapStore<T extends ISwapRecordLike> {
	constructor(
		private readonly storage: IWalletDataStorage,
		private readonly key: string,
		private readonly label: string
	) {}

	/**
	 * Read the document. A damaged one (not JSON, or not this shape) is
	 * NEVER treated as empty: it may hold the only copy of a key, and
	 * starting fresh would let the next write bury it. The bytes are kept
	 * under a dated `<key>.damaged.<time>` key and the error names that
	 * key, so an operator can recover the records by hand.
	 */
	private load(): IDocument<T> {
		const raw = this.storage.loadWalletData(this.key);
		if (raw === null) return { version: 1, swaps: Object.create(null) };
		try {
			const parsed = JSON.parse(raw) as Partial<IDocument<T>> | null;
			if (
				(parsed?.version !== 1 && parsed?.version !== 2) ||
				!parsed.swaps ||
				typeof parsed.swaps !== 'object' ||
				Array.isArray(parsed.swaps)
			) {
				throw new Error('expected a version 1 or 2 swap document');
			}
			for (const [id, row] of Object.entries(parsed.swaps)) {
				if (row?.swapIdHex !== id || typeof row.paymentHashHex !== 'string') {
					throw new Error('invalid swap record');
				}
				if (parsed.version === 1 && row.secrets !== undefined) {
					throw new Error('derived swap secrets require a version 2 document');
				}
			}
			return {
				version: parsed.version,
				swaps: Object.assign(Object.create(null), parsed.swaps)
			};
		} catch (err) {
			const kept = `${this.key}.damaged.${Date.now()}`;
			let location = `the original remains at "${this.key}"`;
			try {
				this.storage.saveWalletData(kept, raw);
				location = `a copy was kept under "${kept}"`;
			} catch {
				/* the original stays where it is */
			}
			throw new SwapError(
				`${this.label} swap store is damaged (${String(err)}), ${location}`,
				'storage'
			);
		}
	}

	restore(): T[] {
		return this.list();
	}

	list(): T[] {
		return Object.values(this.load().swaps);
	}

	get(swapIdHex: string): T | null {
		return this.load().swaps[swapIdHex] ?? null;
	}

	has(paymentHashHex: string): boolean {
		return this.list().some((r) => r.paymentHashHex === paymentHashHex);
	}

	/** Refuse duplicate creates before replacing any stored key material. */
	insert(record: T): T {
		const doc = this.load();
		if (doc.swaps[record.swapIdHex]) {
			throw new SwapError('a swap with this swap ID already exists', 'state');
		}
		if (
			Object.values(doc.swaps).some(
				(row) => row.paymentHashHex === record.paymentHashHex
			)
		) {
			throw new SwapError(
				'a swap with this payment hash already exists',
				'state'
			);
		}
		return this.write(doc, record);
	}

	/** Read, merge and save synchronously so handles sharing storage retain each other's records. */
	upsert(record: T): T {
		return this.write(this.load(), record);
	}

	update(record: T, patch: Partial<T>): T {
		const doc = this.load();
		const current = doc.swaps[record.swapIdHex] ?? record;
		return this.write(doc, { ...current, ...patch });
	}

	private write(doc: IDocument<T>, record: T): T {
		const stored = { ...record, updatedAt: Date.now() };
		doc.swaps[record.swapIdHex] = stored;
		if (record.secrets !== undefined) {
			if (!isSwapSecretRef(record.secrets)) {
				throw new SwapError('invalid swap secret reference', 'storage');
			}
			doc.version = 2;
		}
		this.storage.saveWalletData(this.key, JSON.stringify(doc));
		return stored;
	}
}

export class ReverseSwapStore extends SwapStore<IReverseSwapRecord> {
	constructor(storage: IWalletDataStorage) {
		super(storage, REVERSE_SWAP_STORAGE_KEY, 'reverse');
	}
}

export class SubmarineSwapStore extends SwapStore<ISubmarineSwapRecord> {
	constructor(storage: IWalletDataStorage) {
		super(storage, SUBMARINE_SWAP_STORAGE_KEY, 'submarine');
	}
}
