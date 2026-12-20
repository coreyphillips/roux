import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage, MemoryStorage } from '../../src/storage';
import {
	assertUnused,
	listLndRegtestFundingAttempts,
	loadAttempt,
	loadLndRegtestCheckpoint,
	reserveFunding,
	retainCheckpoint
} from '../../src/direct-funding/lnd-journal';
import type { ILndRegtestRecoveryStatus } from '../../src/lnd';

const requestId = '11'.repeat(32);
const txid = '22'.repeat(32);
const initial = {
	txid,
	feeSat: 1000,
	terms: {
		requestId,
		point: txid + ':0',
		payerPoint: '33'.repeat(32) + ':1',
		recipient: 'receiver',
		provider: 'opener',
		capacitySat: 150000,
		localBalanceSat: 100000,
		maxReserveSat: 1500,
		maxMinerFeeSat: 1000,
		expiresAtMs: 1000
	},
	recovery: {
		expiryHeight: 2123,
		requiredConfs: 6,
		backup: 'opaque',
		receiverCommitmentPoint: 'point'
	}
};
const checkpoint: ILndRegtestRecoveryStatus = {
	requestId,
	txid,
	state: 'canceled-unconfirmed',
	tip: '44'.repeat(32),
	height: 2123,
	expiryHeight: 2123,
	confirmations: 0,
	spends: []
};

describe('LND funding journal', function () {
	let root: string;
	let file: string;
	let wallet: FileStorage;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'roux-journal-'));
		file = join(root, 'ledger.json');
		wallet = new FileStorage(file);
		wallet.saveWalletData('unrelated', 'preserve');
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	for (const boundary of ['before', 'after', 'file-error', 'directory-error']) {
		it(
			'preserves both rows or neither at file replacement (' + boundary + ')',
			() => {
				const result = spawnSync(
					process.execPath,
					[
						'--no-strip-types',
						'-r',
						'ts-node/register/transpile-only',
						join(__dirname, 'fixtures/lnd-journal-crash.cjs'),
						file,
						boundary
					],
					{ timeout: 10000, encoding: 'utf8' }
				);
				if (result.error) throw result.error;
				if (boundary.endsWith('-error'))
					assert.equal(result.status, 0, result.stderr);
				else assert.equal(result.signal, 'SIGKILL', result.stderr);
				const restored = new FileStorage(file);
				const replaced = boundary === 'after' || boundary === 'directory-error';
				assert.equal(
					restored.loadWalletData('request'),
					replaced ? 'reserved' : null
				);
				assert.equal(
					restored.loadWalletData('coin'),
					replaced ? 'owner' : null
				);
				assert.equal(restored.loadWalletData('unrelated'), 'preserve');
				if (boundary !== 'before')
					assert.deepEqual(readdirSync(root), ['ledger.json']);
				restored.saveWalletData('other', 'still usable');
				assert.equal(
					restored.loadWalletData('request'),
					replaced ? 'reserved' : null
				);
			}
		);
	}
	it('discovers each step after reopening and keeps the signed bytes and backup private', () => {
		const next = reserveFunding(wallet, initial);
		for (const lastStep of [
			'reserved',
			'signing',
			'signed',
			'publishing',
			'submitted'
		] as const) {
			if (lastStep !== 'reserved')
				next(lastStep, lastStep === 'signed' ? 'signed-bytes' : undefined);
			const restored = new FileStorage(file);
			assert.deepEqual(listLndRegtestFundingAttempts(restored), [
				{ requestId, txid, lastStep }
			]);
			const record = loadAttempt(restored, requestId);
			assert.deepEqual(record.recovery, initial.recovery);
			assert.equal(
				record.hex,
				lastStep === 'reserved' || lastStep === 'signing'
					? undefined
					: 'signed-bytes'
			);
			assert.throws(
				() => assertUnused(restored, initial.terms),
				/already attempted/
			);
			assert.throws(
				() =>
					assertUnused(restored, {
						...initial.terms,
						requestId: '55'.repeat(32)
					}),
				/already attempted/
			);
		}
		assert.throws(() => next('signing'), /transition/);
	});
	it('rejects stale and duplicate changes without altering another row', () => {
		const old = readFileSync(file);
		const first = { key: 'reserve', expected: null, value: 'mine' };
		for (const change of [
			first,
			{ key: 'unrelated', expected: null, value: 'replace' }
		]) {
			assert.throws(() => wallet.commitWalletData([first, change]), /changed/);
			assert.deepEqual(readFileSync(file), old);
		}
		const next = reserveFunding(wallet, initial);
		assert.throws(() => next('publishing'), /transition/);
		wallet.saveWalletData(
			'lnd-self-funding:coin:' + initial.terms.payerPoint,
			'other'
		);
		assert.throws(() => next('signing'), /changed/);
		assert.throws(() => listLndRegtestFundingAttempts(wallet), /reservation/);
		assert.throws(
			() =>
				reserveFunding(wallet, {
					...initial,
					terms: {
						...initial.terms,
						requestId: '77'.repeat(32),
						payerPoint: '88'.repeat(32) + ':1'
					}
				}),
			/reservation/
		);
	});
	it('refuses volatile, non-atomic and non-persisting storage', () => {
		assert.throws(() => reserveFunding(new MemoryStorage(), initial), /atomic/);
		const store = {
			saveWalletData: (): void => {},
			loadWalletData: (): null => null
		};
		assert.throws(() => reserveFunding(store, initial), /atomic/);
		assert.throws(
			() =>
				reserveFunding({ ...store, commitWalletData: (): void => {} }, initial),
			/retain/
		);
	});
	it('pins only the first eligible observation and rejects damaged or mismatched history', () => {
		const next = reserveFunding(wallet, initial);
		assert.throws(() => retainCheckpoint(wallet, checkpoint), /Invalid/);
		next('signing');
		next('signed', 'bytes');
		next('publishing');
		for (const change of [
			{ tip: 'bad' },
			{ height: 2124 },
			{ expiryHeight: 2122 },
			{ confirmations: 1 },
			{ txid: '55'.repeat(32) },
			{ state: 'unresolved' as const },
			{ state: 'confirmed-after-cancellation' as const }
		])
			assert.throws(
				() => retainCheckpoint(wallet, { ...checkpoint, ...change }),
				/Invalid/
			);
		assert.equal(loadLndRegtestCheckpoint(wallet, requestId), null);
		retainCheckpoint(wallet, checkpoint);
		assert.throws(
			() => retainCheckpoint(wallet, { ...checkpoint, tip: '66'.repeat(32) }),
			/changed/
		);
		assert.deepEqual(
			loadLndRegtestCheckpoint(new FileStorage(file), requestId),
			checkpoint
		);
		wallet.saveWalletData(
			'lnd-self-funding:request:' + requestId + ':checkpoint',
			JSON.stringify({ ...checkpoint, txid: 'wrong' })
		);
		assert.throws(() => loadLndRegtestCheckpoint(wallet, requestId), /Invalid/);
	});
});
