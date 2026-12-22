import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import {
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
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
	it('allows one of four processes across two copies to reserve the sweep', async () => {
		open(true).advance('reviewed');
		const copy = join(root, 'copy');
		copyFileSync(file, copy);
		const children = [file, file, copy, copy].map((path) => {
			const child = fork(
				join(__dirname, 'fixtures/lnd-exit-owner.ts'),
				[path, file + '.wallet'],
				{
					execArgv: [
						'--no-strip-types',
						'-r',
						'ts-node/register/transpile-only'
					]
				}
			);
			const exited = once(child, 'exit');
			const exchange = async (message: IDecision | string): Promise<string> => {
				const response = once(child, 'message');
				child.send(message);
				const [outcome] = await Promise.race([response, exited]);
				assert.equal(typeof outcome, 'string', 'Owner exited before replying');
				return outcome;
			};
			return { child, exited, exchange };
		});
		try {
			const prepared = await Promise.all(
				children.map((owner) => owner.exchange(decision))
			);
			assert.deepEqual(prepared, ['ready', 'ready', 'ready', 'ready']);
			const results = await Promise.all(
				children.map((owner) => owner.exchange('commit'))
			);
			assert.deepEqual(results.sort(), [
				'Lost recovery claim in owner',
				'Lost recovery claim in owner',
				'Lost recovery claim in wallet',
				'won'
			]);
			for (const owner of children)
				assert.deepEqual(await owner.exited, [0, null]);
			assert.equal(open().record?.stage, 'signing-sweep');
		} finally {
			for (const { child } of children)
				if (child.exitCode === null) child.kill('SIGKILL');
			await Promise.allSettled(children.map((owner) => owner.exited));
		}
	});
	it('rejects a delayed review even when a rival has already begun signing', () => {
		const delayed = open(true).prepare('reviewed');
		const active = open(true);
		active.advance('reviewed');
		active.advance('signing-sweep');
		assert.throws(delayed, /Lost recovery claim in owner/);
		assert.equal(open().record?.stage, 'signing-sweep');
	});
	it('reserves one outpoint across different requests, destinations and files', () => {
		const other = new FileStorage(join(root, 'copy'));
		const changed = {
			...decision,
			requestId: 'ef'.repeat(32),
			destination: 'other wallet'
		};
		const delayed = new ExitJournal(other, wallet, changed, true).prepare(
			'reviewed'
		);
		open(true).advance('reviewed');
		assert.throws(delayed, /Lost recovery claim in wallet/);
		assert.throws(
			() => new ExitJournal(other, wallet, changed, false),
			/Inconsistent wallet/
		);
		assert.equal(open().record?.destination, decision.destination);
	});
	it('keeps a stale copy from repeating an action after a saved reply', () => {
		open(true).advance('reviewed');
		const copy = join(root, 'copy');
		writeFileSync(copy, readFileSync(file), { mode: 0o600 });
		const resume = (): ExitJournal =>
			new ExitJournal(new FileStorage(copy), wallet, decision, false);
		const delayed = resume().prepare('signing-sweep');
		const winner = open();
		winner.advance('signing-sweep');
		winner.advance('sweep-signed', { sweep: reply });
		assert.throws(delayed, /Lost recovery claim in wallet/);
		assert.equal(resume().record?.stage, 'signing-sweep');
		assert.throws(() => resume().advance('signing-sweep'), /transition/);
		winner.advance('signing-close');
		assert.throws(resume, /Inconsistent wallet/);
		assert.equal(open().record?.stage, 'signing-close');
	});
	it('leaves independent outpoints available in the same wallet', () => {
		const other = new ExitJournal(
			ledger,
			wallet,
			{
				...decision,
				requestId: 'ef'.repeat(32),
				point: 'ba'.repeat(32) + ':0'
			},
			true
		);
		const first = open(true).prepare('reviewed');
		other.advance('reviewed');
		first();
		open().advance('signing-sweep');
		other.advance('signing-sweep');
		assert.equal(open().record?.stage, 'signing-sweep');
		other.check();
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
