/**
 * Where roux keeps durable state.
 *
 * Two kinds of durable state live here. The direct-funding PAYMENT record
 * (which coin was offered to which request, the offer bytes, the witness
 * once it left, the receipt once it arrived) holds no private key: the
 * witness is public the moment the transaction is broadcast, though the
 * records do say what this device paid and to whom. By default, swap
 * records also hold private claim or refund keys and reverse preimages.
 * Protect the ledger as a wallet file. A host that supplies `swaps.secrets`
 * derives those values from its own seed for new swaps. Both the ledger
 * and the seed must survive a restart.
 */

import * as fs from 'fs';
import * as path from 'path';

/** One conditional write. A null expectation requires an absent key. */
export interface IWalletChange {
	key: string;
	expected: string | null;
	value: string;
}

/** The store shape beignet's engines persist through. */
export interface IWalletDataStorage {
	saveWalletData(key: string, value: string): void;
	loadWalletData(key: string): string | null;
	/** Serialize across processes, check every expectation, then commit
	 * all rows durably or throw. Include ordinary writes in the same lock.
	 * The self-funding writer requires this capability. */
	commitWalletData?(changes: readonly IWalletChange[]): void;
}

/**
 * Records that live only as long as the process. Fine for quotes, tests and
 * a deliberate choice; refused by default for anything that moves funds,
 * since a crash would forget a payment record or a swap's claim key (see
 * `allowEphemeralStorage` on BeignetClient).
 */
export class MemoryStorage implements IWalletDataStorage {
	readonly ephemeral = true as const;
	private readonly rows = new Map<string, string>();

	saveWalletData(key: string, value: string): void {
		this.rows.set(key, value);
	}

	loadWalletData(key: string): string | null {
		return this.rows.get(key) ?? null;
	}
}

/** A rejected comparison changed no rows. I/O errors are never retryable here. */
export class WalletDataConflict extends Error {
	constructor() {
		super('Wallet data changed during commit');
	}
}

// The project also builds against Node 20 types, before node:sqlite.
interface IWriterLock {
	exec(sql: string): void;
	close(): void;
}

function checkRegularFile(file: string): void {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (stat && (!stat.isFile() || stat.nlink !== 1))
		throw new Error(
			'Wallet files must be regular files without links: ' + file
		);
}

/**
 * One JSON file, written atomically (temp file, then rename) with mode 0600.
 * A crash mid-write leaves the previous file intact rather than a truncated
 * one, which matters because a payment record written BEFORE a witness leaves
 * the device is what stops a retry from paying twice.
 */
export class FileStorage implements IWalletDataStorage {
	private readonly filePath: string;

	constructor(filePath: string) {
		this.filePath = path.resolve(filePath);
		if (/\.roux-lock(\b|$)/i.test(path.basename(this.filePath)))
			throw new Error('Reserved wallet lock path');
	}

	private load(): Record<string, string> {
		try {
			const raw = fs.readFileSync(this.filePath, 'utf8');
			const parsed = JSON.parse(raw) as unknown;
			if (
				!parsed ||
				typeof parsed !== 'object' ||
				Array.isArray(parsed) ||
				!Object.values(parsed).every((value) => typeof value === 'string')
			) {
				throw new Error(
					'Invalid wallet storage file. Expected a map of string values.'
				);
			}
			return Object.assign(Object.create(null), parsed);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
			return Object.create(null);
		}
	}

	saveWalletData(key: string, value: string): void {
		this.update((rows) => {
			rows[key] = value;
		});
	}

	commitWalletData(changes: readonly IWalletChange[]): void {
		if (process.platform === 'win32')
			throw new Error('Durable wallet batches require directory sync');
		this.update((rows) => {
			const seen = new Set<string>();
			for (const { key, expected, value } of changes) {
				if (seen.has(key) || typeof value !== 'string')
					throw new Error('Wallet data changed during commit');
				if ((rows[key] ?? null) !== expected) throw new WalletDataConflict();
				seen.add(key);
				rows[key] = value;
			}
		});
	}

	// The JSON inode changes at every rename. Lock a stable sibling instead.
	// SQLite holds an OS lock only for this synchronous read-modify-write.
	// No wallet data goes into SQLite. Never unlink the lock on timeout.
	private update(mutate: (rows: Record<string, string>) => void): void {
		const dir = path.dirname(this.filePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const lock = this.filePath + '.roux-lock';
		checkRegularFile(lock);
		const { DatabaseSync } = require('node:sqlite') as {
			DatabaseSync: new (filename: string) => IWriterLock;
		};
		const db = new DatabaseSync(lock);
		try {
			db.exec('PRAGMA busy_timeout = 2000');
			// The sidecar holds no data. Keep its empty rollback journal off disk.
			db.exec('PRAGMA journal_mode = MEMORY');
			db.exec('BEGIN IMMEDIATE');
			checkRegularFile(this.filePath);
			const rows = this.load();
			mutate(rows);
			this.replace(rows, dir);
		} finally {
			// Closing rolls back the empty transaction, including on exceptions.
			db.close();
		}
	}

	private replace(rows: Record<string, string>, dir: string): void {
		const tmp =
			this.filePath +
			'.' +
			process.pid +
			'.' +
			process.hrtime.bigint() +
			'.tmp';
		const fd = fs.openSync(tmp, 'wx', 0o600);
		let renamed = false;
		try {
			try {
				fs.writeFileSync(fd, JSON.stringify(rows));
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			fs.renameSync(tmp, this.filePath);
			renamed = true;
			if (process.platform !== 'win32') {
				const directory = fs.openSync(dir, 'r');
				try {
					fs.fsyncSync(directory);
				} finally {
					fs.closeSync(directory);
				}
			}
		} finally {
			if (!renamed) fs.rmSync(tmp, { force: true });
		}
	}

	loadWalletData(key: string): string | null {
		return this.load()[key] ?? null;
	}
}

/** True for storage that forgets everything when the process exits. */
export function isEphemeralStorage(storage: IWalletDataStorage): boolean {
	return (storage as { ephemeral?: boolean }).ephemeral === true;
}

/**
 * Thrown before any wire traffic when an operation that moves funds would
 * record its state in ephemeral storage it was never told to accept.
 */
export class EphemeralStorageError extends Error {
	constructor(what: string) {
		super(
			`${what} needs durable storage. Pass FileStorage or your wallet's own storage. ` +
				'For temporary records, explicitly pass MemoryStorage or set ' +
				'`allowEphemeralStorage: true` on BeignetClient.'
		);
		this.name = 'EphemeralStorageError';
	}
}
