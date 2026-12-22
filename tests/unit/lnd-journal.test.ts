import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork, spawnSync } from 'node:child_process';
import {
	linkSync,
	symlinkSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage, IWalletChange, MemoryStorage } from '../../src/storage';
import {
	assertUnused,
	listLndRegtestFundingAttempts,
	loadAttempt,
	loadLndRegtestCheckpoint,
	reserveFunding,
	retainCheckpoint
} from '../../src/direct-funding/lnd-journal';
import {
	ILndRegtestRecoveryStatus,
	resumeLndRegtestRecoveryScan
} from '../../src/lnd';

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
					assert.deepEqual(readdirSync(root).sort(), [
						'ledger.json',
						'ledger.json.roux-lock'
					]);
				restored.saveWalletData('other', 'still usable');
				assert.equal(
					restored.loadWalletData('request'),
					replaced ? 'reserved' : null
				);
			}
		);
	}
	it('blocks both kinds of writer across rename and releases the lock on death', async () => {
		const child = fork(
			join(__dirname, 'fixtures/lnd-journal-crash.cjs'),
			[file, 'hold'],
			{
				execArgv: ['--no-strip-types', '-r', 'ts-node/register/transpile-only']
			}
		);
		const exit = once(child, 'exit');
		try {
			const [stage] = await Promise.race([once(child, 'message'), exit]);
			assert.equal(stage, 'replaced');
			assert.equal(wallet.loadWalletData('coin'), 'owner');
			const bytes = readFileSync(file);
			assert.throws(
				() => wallet.saveWalletData('other', 'busy'),
				/database is locked/
			);
			assert.throws(
				() =>
					wallet.commitWalletData([
						{ key: 'coin', expected: null, value: 'busy' }
					]),
				/database is locked/
			);
			assert.deepEqual(readFileSync(file), bytes);
		} finally {
			child.kill('SIGKILL');
			assert.deepEqual(await exit, [null, 'SIGKILL']);
		}
		assert.throws(
			() =>
				wallet.commitWalletData([
					{ key: 'coin', expected: null, value: 'stale' }
				]),
			/changed/
		);
		wallet.saveWalletData('other', 'ok');
		assert.equal(wallet.loadWalletData('request'), 'reserved');
		assert.equal(wallet.loadWalletData('coin'), 'owner');
		assert.equal(wallet.loadWalletData('other'), 'ok');
	});

	it('refuses a separate scan handle pointing to the funding ledger', async () => {
		reserveFunding(wallet, initial);
		const bytes = readFileSync(file);
		await assert.rejects(
			resumeLndRegtestRecoveryScan(
				{ rpc: async () => assert.fail('Unexpected scan RPC') },
				{ host: 'localhost', ca: '', macaroonHex: '' },
				wallet,
				requestId,
				new FileStorage(file)
			),
			/Separate rescan storage/
		);
		assert.deepEqual(readFileSync(file), bytes);
	});

	it('rejects links that could split a wallet or replace the lock', () => {
		const alias = join(root, 'alias.json');
		symlinkSync(file, alias);
		assert.throws(
			() => new FileStorage(alias).saveWalletData('k', 'x'),
			/links/
		);
		assert.throws(() => new FileStorage(file + '.roux-lock'), /Reserved/);
		linkSync(file, join(root, 'copy.json'));
		assert.throws(
			() => wallet.saveWalletData('k', 'x'),
			(error: Error) => error.message.includes(file)
		);
		assert.equal(wallet.loadWalletData('unrelated'), 'preserve');
	});

	for (const race of [
		'coin',
		'request',
		'independent before',
		'independent after'
	]) {
		it('preserves competing reservations for ' + race, () => {
			const otherId = race === 'request' ? requestId : '55'.repeat(32);
			const otherTx = '66'.repeat(32);
			const other = {
				...initial,
				txid: otherTx,
				terms: {
					...initial.terms,
					requestId: otherId,
					point: otherTx + ':0',
					payerPoint:
						race === 'coin' ? initial.terms.payerPoint : '77'.repeat(32) + ':1'
				}
			};
			// Force both sides of the comparison and readback boundary.
			let first = true;
			class Interleaved extends FileStorage {
				commitWalletData(changes: readonly IWalletChange[]): void {
					const inject = first;
					first = false;
					if (inject && race !== 'independent after')
						reserveFunding(wallet, other);
					super.commitWalletData(changes);
					if (inject && race === 'independent after')
						reserveFunding(wallet, other);
				}
			}
			const reserve = (): ReturnType<typeof reserveFunding> =>
				reserveFunding(new Interleaved(file), initial);
			if (race.startsWith('independent')) {
				reserve()('signing');
				assert.equal(loadAttempt(wallet, requestId).state, 'signing');
				assert.equal(listLndRegtestFundingAttempts(wallet).length, 2);
			} else {
				assert.throws(reserve, /already attempted/);
				assert.equal(listLndRegtestFundingAttempts(wallet).length, 1);
			}
			assert.equal(loadAttempt(wallet, otherId).txid, otherTx);
			assert.equal(wallet.loadWalletData('unrelated'), 'preserve');
		});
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
	it('requires the negotiated funding depth to pin an open channel', () => {
		const next = reserveFunding(wallet, initial);
		next('signing');
		next('signed', 'bytes');
		const open = { ...checkpoint, state: 'open' as const, confirmations: 6 };
		for (const confirmations of [1, 5, 2124])
			assert.throws(
				() => retainCheckpoint(wallet, { ...open, confirmations }),
				/Invalid/
			);
		retainCheckpoint(wallet, open);
		assert.deepEqual(
			loadLndRegtestCheckpoint(new FileStorage(file), requestId),
			open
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
