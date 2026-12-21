/** Durable request history lives outside the replaceable working directory.
 * Every process must use the same private, stable parent for this Core. */
import { randomBytes } from 'node:crypto';
import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	renameSync
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { FileStorage } from '../storage';
import { hash } from './lnd-chain';

interface IHistory {
	version: 1;
	anchor: string;
	directory: string;
	epoch: string;
	attempts: Record<string, string>;
}

interface ILock {
	exec(sql: string): void;
	close(): void;
}

function identity(path: string): string {
	const info = lstatSync(resolve(path), {
		bigint: true,
		throwIfNoEntry: false
	});
	if (!info?.isDirectory())
		throw new Error('Missing or invalid history directory');
	return info.dev + ':' + info.ino;
}

function anchor(directory: string): string {
	return resolve(directory) + '.roux-history';
}

function anchorId(root: string): string {
	return [identity(dirname(root)), basename(root), identity(root)].join('/');
}

function checkFile(path: string, optional = false): void {
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info && optional) return;
	if (!info?.isFile() || info.nlink !== 1)
		throw new Error('Missing or invalid history file');
}

function acquire(path: string, sql: string, create = false): ILock | undefined {
	checkFile(path, create);
	const { DatabaseSync } = require('node:sqlite') as {
		DatabaseSync: new (file: string) => ILock;
	};
	const lock = new DatabaseSync(path);
	try {
		lock.exec(sql);
		return lock;
	} catch (error) {
		lock.close();
		if (error.errcode === 5) return undefined;
		throw error;
	}
}

// Take a shared OS lock across the transfer so an exclusive repair must
// wait. Only callers requesting the same hash contend across network I/O.
export function lockTransfer(
	directory: string,
	key: string
): { close(): void } | undefined {
	const root = anchor(directory);
	loadAnchor(root);
	const lease = acquire(
		join(root, 'gate.sqlite'),
		'BEGIN; SELECT * FROM sqlite_schema'
	);
	if (!lease) return;
	try {
		const block = acquire(
			join(root, hash(key) + '.sqlite'),
			'BEGIN IMMEDIATE',
			true
		);
		if (block)
			return {
				close(): void {
					try {
						block.close();
					} finally {
						lease.close();
					}
				}
			};
	} catch (error) {
		lease.close();
		throw error;
	}
	lease.close();
	return undefined;
}

function read(path: string): string {
	checkFile(path);
	const value = new FileStorage(path).loadWalletData('history');
	if (!value) throw new Error('Missing history record');
	return value;
}

function write(path: string, expected: string | null, value: string): void {
	new FileStorage(path).commitWalletData([{ key: 'history', expected, value }]);
}

function loadAnchor(root: string): { raw: string; state: IHistory } {
	const id = anchorId(root);
	const raw = read(join(root, 'anchor.json'));
	const state: IHistory = JSON.parse(raw);
	if (
		state?.version !== 1 ||
		state.anchor !== id ||
		typeof state.directory !== 'string' ||
		!state.attempts ||
		typeof state.attempts !== 'object' ||
		Array.isArray(state.attempts)
	)
		throw new Error('Invalid history anchor');
	hash(state.epoch);
	for (const [key, value] of Object.entries(state.attempts)) {
		hash(key);
		hash(value);
	}
	return { raw, state };
}

function checkCopy(directory: string, id: string, raw: string): void {
	if (
		identity(directory) !== id ||
		read(join(directory, 'requests.json')) !== raw
	)
		throw new Error(
			'History directory changed. Recover from the current anchor'
		);
}

export function readHistory(directory: string): IHistory {
	const root = anchor(directory);
	identity(root);
	// Keep a concurrent writer from exposing a half-updated pair to a review.
	const guard = acquire(
		join(root, 'gate.sqlite'),
		'PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE'
	);
	if (!guard) throw new Error('History review busy');
	try {
		const { raw, state } = loadAnchor(root);
		checkCopy(directory, state.directory, raw);
		return state;
	} finally {
		guard.close();
	}
}

// BEGIN IMMEDIATE serializes short updates across different hashes and
// coexists with the transfer leases. Never send between the two commits.
export function recordAttempt(
	directory: string,
	key: string,
	epoch: string,
	prior: string | null
): 'saved' | 'busy' | 'review-required' {
	const root = anchor(directory);
	identity(root);
	const writer = acquire(join(root, 'gate.sqlite'), 'BEGIN IMMEDIATE');
	if (!writer) return 'busy';
	try {
		const { raw, state } = loadAnchor(root);
		checkCopy(directory, state.directory, raw);
		if (epoch !== state.epoch || (state.attempts[key] ?? null) !== prior)
			return 'review-required';
		state.attempts[key] = randomBytes(32).toString('hex');
		const next = JSON.stringify(state);
		write(join(root, 'anchor.json'), raw, next);
		checkCopy(directory, state.directory, raw);
		write(join(directory, 'requests.json'), raw, next);
		checkCopy(directory, state.directory, next);
		return 'saved';
	} finally {
		writer.close();
	}
}

function syncParent(directory: string): void {
	const fd = openSync(dirname(directory), 'r');
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function requireAbsent(path: string): void {
	if (lstatSync(path, { throwIfNoEntry: false }))
		throw new Error('Set aside the existing history directory first');
}

// Build the replacement privately. A crash after updating the anchor but
// before installation leaves the path absent and recovery can run again.
function install(
	directory: string,
	prior?: ReturnType<typeof loadAnchor>
): void {
	const root = anchor(directory);
	requireAbsent(directory);
	const staging = mkdtempSync(directory + '.new-');
	const state: IHistory = {
		version: 1,
		anchor: anchorId(root),
		directory: identity(staging),
		epoch: randomBytes(32).toString('hex'),
		attempts: prior?.state.attempts ?? {}
	};
	const next = JSON.stringify(state);
	write(join(staging, 'requests.json'), null, next);
	write(join(root, 'anchor.json'), prior?.raw ?? null, next);
	requireAbsent(directory);
	renameSync(staging, directory);
	syncParent(directory);
}

/** New installations only. Never call this as a fallback for lost history. */
export function initializeLndRegtestHistory(directory: string): void {
	const path = resolve(directory);
	requireAbsent(path);
	const root = anchor(path);
	mkdirSync(root, { mode: 0o700 });
	syncParent(path);
	const guard = acquire(join(root, 'gate.sqlite'), 'BEGIN EXCLUSIVE', true);
	if (!guard) throw new Error('History setup busy');
	try {
		install(path);
	} finally {
		guard.close();
	}
}

/** Set aside a damaged directory before calling. No peer is contacted. */
export function recoverLndRegtestHistory(
	directory: string
): 'busy' | 'recovered' {
	const path = resolve(directory);
	const root = anchor(path);
	identity(root);
	const guard = acquire(join(root, 'gate.sqlite'), 'BEGIN EXCLUSIVE');
	if (!guard) return 'busy';
	try {
		install(path, loadAnchor(root));
		return 'recovered';
	} finally {
		guard.close();
	}
}
