import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	ExitJournal,
	fingerprint,
	IDecision,
	savedReview
} from '../wire/lnd-scb/exit-journal';

const decision: IDecision = {
	requestId: 'ab'.repeat(32),
	point: '23'.repeat(32) + ':0',
	binding: 'cd'.repeat(32),
	destination: 'reviewed-wallet',
	anchor: { height: 2129, hash: '45'.repeat(32) }
};
const reply = { packet: 'order', answer: 'signed' };
const pair = { closeHex: 'close bytes', sweepHex: 'sweep bytes', delay: 144 };
const request = 'test-exit:request:' + decision.requestId;
const head = 'test-exit:outpoint:' + decision.point;

describe('Owner and wallet recovery records', () => {
	let root: string, file: string;
	let ledger: FileStorage, wallet: FileStorage;
	const open = (begin = false, terms = decision): ExitJournal =>
		new ExitJournal(ledger, wallet, terms, begin);
	const ready = (): ExitJournal => {
		const j = open(true);
		j.advance('reviewed');
		j.advance('signing-sweep');
		j.advance('sweep-signed', { sweep: reply });
		j.advance('signing-close');
		j.advance('close-signed', { close: reply });
		j.advance('ready', { pair });
		return j;
	};
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'roux-exit-unit-'));
		file = join(root, 'owner');
		ledger = new FileStorage(file);
		wallet = new FileStorage(file + '.wallet');
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it('requires a new review and refuses a second one for this outpoint', () => {
		assert.throws(() => open(), /Missing exit/);
		const first = open(true),
			second = open(true);
		first.advance('reviewed');
		assert.throws(() => second.advance('reviewed'), /Stale/);
		assert.throws(() => open(true), /already reviewed/);
		assert.throws(
			() => open(true, { ...decision, requestId: 'ef'.repeat(32) }),
			/Stale/
		);
		const stale = open();
		open().advance('signing-sweep');
		assert.throws(() => stale.advance('signing-sweep'), /Stale/);
	});
	it('binds the decision, opening evidence, destination and exact tip', () => {
		ready();
		assert.deepEqual(savedReview(ledger, decision.requestId), {
			anchor: decision.anchor,
			destination: decision.destination
		});
		for (const change of [
			{ destination: 'other' },
			{ binding: '00'.repeat(32) },
			{ point: '11'.repeat(32) + ':0' },
			{ anchor: { ...decision.anchor, height: 2130 } }
		])
			assert.throws(
				() => open(false, { ...decision, ...change }),
				/Changed exit decision/
			);
	});
	it('refuses a redirected payout even when the owner journal was replaced', () => {
		open(true).advance('reviewed');
		const altered = { ...decision, destination: 'other wallet' };
		const raw = JSON.stringify({ ...altered, stage: 'reviewed' });
		ledger.saveWalletData(request, raw);
		ledger.saveWalletData(head, fingerprint(raw));
		assert.throws(() => open(false, altered), /Inconsistent wallet/);
	});
	it('refuses skipped stages, missing replies and changed evidence', () => {
		const j = open(true);
		j.advance('reviewed');
		assert.throws(() => j.advance('ready', { pair }), /transition/);
		j.advance('signing-sweep');
		assert.throws(() => j.advance('sweep-signed'), /Incomplete/);
		j.advance('sweep-signed', { sweep: reply });
		assert.throws(
			() => j.advance('signing-close', { sweep: reply }),
			/replace/
		);
	});
	it('stops if the wallet write failed after the owner recorded intent', () => {
		const j = open(true);
		j.advance('reviewed');
		wallet.commitWalletData = (): never => {
			throw new Error('Wallet write interrupted');
		};
		assert.throws(() => j.advance('signing-sweep'), /interrupted/);
		assert.throws(() => open(), /Inconsistent wallet/);
	});
	it('refuses an owner or wallet rollback across a publication', () => {
		const j = ready();
		const original = readFileSync(file),
			oldWallet = readFileSync(file + '.wallet');
		j.advance('publishing-close');
		const committed = readFileSync(file);
		writeFileSync(file, original);
		assert.throws(() => open(), /Inconsistent wallet/);
		writeFileSync(file, committed);
		writeFileSync(file + '.wallet', oldWallet);
		assert.throws(() => open(), /Inconsistent wallet/);
	});
	it('rejects a changed transaction even if both owner rows were rewritten', () => {
		ready().advance('publishing-close');
		const row = JSON.parse(ledger.loadWalletData(request)!);
		row.pair.sweepHex = 'different bytes';
		const value = JSON.stringify(row);
		ledger.saveWalletData(request, value);
		assert.throws(() => open(), /Stale/);
		ledger.saveWalletData(head, fingerprint(value));
		assert.throws(() => open(), /Inconsistent wallet/);
	});
	it('requires the original close block and the full relative delay', () => {
		ready().advance('publishing-close');
		assert.throws(() => open().advance('waiting'), /Incomplete/);
		const inclusion = { height: 2130, hash: 'ab'.repeat(32) };
		open().advance('waiting', { inclusion });
		open().advance('publishing-sweep');
		const payout = { height: 2273, hash: 'bc'.repeat(32) };
		assert.throws(() => open().advance('complete', { payout }));
		open().advance('complete', { payout: { ...payout, height: 2274 } });
		assert.equal(open().record?.stage, 'complete');
		assert.throws(() => open().advance('publishing-sweep'), /transition/);
	});
});
