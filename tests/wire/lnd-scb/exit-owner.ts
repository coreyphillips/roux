/** One disposable process per review. The local fixture owns the RPC
 * connections and never tells this process which transaction to resume. */
import assert from 'node:assert/strict';
import { closeSync, openSync } from 'node:fs';
import { BitcoinCoreRpcError } from '../../../src/swaps/bitcoin-core-chain';
import { Transaction } from 'bitcoinjs-lib';
import { FileStorage, IWalletChange } from '../../../src/storage';
import {
	listLndRegtestFundingAttempts,
	loadLndRegtestCheckpoint
} from '../../../src/lnd';
import { loadAttempt } from '../../../src/direct-funding/lnd-journal';
import type { Session } from './session';
import { archivedExit, recoverTestOpening } from './late-close';
import {
	Advance,
	ExitJournal,
	fingerprint,
	savedReview,
	Stage
} from './exit-journal';
import { checkTip, reconcileExit, Observed } from './exit-chain';

export interface IJob {
	file: string;
	walletFile: string;
	raceAt?: Stage;
	coordinated?: boolean;
	rescan: boolean;
	lnd: Session['lnd'];
	archive?: string;
	destination?: string;
	begin: boolean;
	interrupt?: string;
}

function call<T>(method: string, params: unknown[] = []): Promise<T> {
	return new Promise((resolve, reject) => {
		process.once(
			'message',
			(reply: { result: T; failed?: boolean; pruned?: boolean }) => {
				if (reply.pruned)
					return reject(
						new BitcoinCoreRpcError(
							method,
							-1,
							'Block not available (pruned data)'
						)
					);
				if (reply.failed) reject(new Error('Regtest RPC failed: ' + method));
				else resolve(reply.result);
			}
		);
		process.send!({ method, params });
	});
}

async function run({
	file,
	walletFile,
	raceAt,
	coordinated,
	rescan,
	lnd,
	archive,
	destination: approvedDestination,
	begin,
	interrupt
}: IJob): Promise<Observed> {
	assert(
		process.env.ROUX_LND_EXIT_REGTEST === '1' &&
			process.env.ROUX_LND_DELAY_REGTEST === '1'
	);
	const stop = async (point: string): Promise<void> => {
		if (interrupt !== point) return;
		if (coordinated) {
			// Park here until the test parent kills all selected processes.
			await call('outage', [point]);
			assert.fail('Unexpected response to outage');
		}
		process.kill(process.pid, 'SIGKILL');
	};
	const storage = new FileStorage(file);
	const attempts = listLndRegtestFundingAttempts(storage);
	assert.equal(attempts.length, 1);
	const { requestId } = attempts[0];
	const saved = loadAttempt(storage, requestId);
	assert(saved.hex && saved.recovery);
	const { terms } = saved;
	const checkpoint = loadLndRegtestCheckpoint(storage, requestId);
	if (archive) assert.equal(checkpoint, null);
	else
		assert(
			checkpoint?.state === 'canceled-unconfirmed',
			'Missing original checkpoint'
		);
	// Only this separate progress file participates in scan crash tests.
	class Progress extends FileStorage {
		commitWalletData(changes: readonly IWalletChange[]): void {
			if (interrupt === 'scan-before') process.kill(process.pid, 'SIGKILL');
			super.commitWalletData(changes);
			if (interrupt === 'scan-after') process.kill(process.pid, 'SIGKILL');
		}
	}
	const scan = rescan
		? { store: new Progress(file + '.scan'), requestId }
		: undefined;
	const session = { core: { rpc: call }, lnd, terms, scan };
	// The owner only receives a new payout address at the first review.
	// Restarts discover it locally and match the independent wallet record.
	const { anchor, destination } = begin
		? { anchor: await checkTip(session), destination: approvedDestination }
		: savedReview(storage, requestId);
	assert(destination);
	const decision = {
		requestId,
		point: terms.point,
		destination,
		anchor,
		binding: fingerprint([saved, checkpoint])
	};
	const journal = new ExitJournal(
		storage,
		new FileStorage(walletFile),
		decision,
		begin
	);
	const unchanged = (): void => {
		assert(
			fingerprint([
				loadAttempt(storage, requestId),
				loadLndRegtestCheckpoint(storage, requestId)
			]) === decision.binding,
			'Changed funding evidence'
		);
		assert.deepEqual(listLndRegtestFundingAttempts(storage), attempts);
		journal.check();
	};
	const advance: Advance = async (stage, data) => {
		unchanged();
		const commit = journal.prepare(stage, data);
		if (stage === raceAt) await call('contend', [stage]);
		commit();
		await stop(stage);
	};
	const step = journal.record?.stage;
	assert(
		step !== 'signing-sweep' && step !== 'signing-close',
		'Unknown signing outcome'
	);
	if (
		step !== 'publishing-close' &&
		step !== 'waiting' &&
		step !== 'publishing-sweep' &&
		step !== 'complete'
	) {
		// Rebuild the PSBTs from the original checked backup, even if both
		// replies survived. signInput verifies each saved signature again.
		let calls = 0;
		// A restart may be several blocks later. Require the original
		// decision in the active chain and one consistent tip per review.
		const decisionBlock = [
			{
				role: 'decision' as const,
				block: anchor,
				tx: Transaction.fromHex(saved.hex)
			}
		];
		const reviewedTip = await checkTip(session, decisionBlock);
		const wallet = {
			destination,
			signPsbt: async (packet: string): Promise<string> => {
				assert(calls < 2);
				const role = calls++ === 0 ? 'sweep' : 'close';
				const tip = await checkTip(session, decisionBlock);
				assert.deepEqual(tip, reviewedTip, 'Changed signing tip');
				unchanged();
				const previous = journal.record?.[role];
				if (previous) {
					assert(previous.packet === packet, 'Changed recovery PSBT');
					return previous.answer;
				}
				if (!journal.record) await advance('reviewed');
				await advance(role === 'sweep' ? 'signing-sweep' : 'signing-close');
				assert.deepEqual(
					await checkTip(session, decisionBlock),
					reviewedTip,
					'Changed signing tip'
				);
				unchanged();
				const answer = await call<string>('signPsbt', [packet]);
				await stop('reply-' + role);
				await advance(role === 'sweep' ? 'sweep-signed' : 'close-signed', {
					[role]: { packet, answer }
				});
				return answer;
			}
		};
		let pair: Awaited<ReturnType<typeof recoverTestOpening>>;
		if (archive) {
			const fd = openSync(archive, 'r');
			let sign: ReturnType<typeof archivedExit>;
			try {
				sign = archivedExit(fd, storage, session);
			} finally {
				closeSync(fd);
			}
			pair = await sign(wallet);
		} else {
			assert(checkpoint);
			pair = await recoverTestOpening(wallet, storage, session, checkpoint);
		}
		assert.equal(calls, 2);
		if (step === 'ready')
			assert(
				fingerprint(journal.record?.pair) === fingerprint(pair),
				'Changed signed pair'
			);
		else await advance('ready', { pair });
	}
	return reconcileExit(
		journal,
		session,
		saved.hex,
		(hex) => call('publish', [hex]),
		stop,
		advance,
		unchanged
	);
}

if (require.main === module && process.send) {
	process.once('message', (job: IJob) => {
		run(job).then(
			(outcome) => process.send!({ outcome }, () => process.disconnect()),
			(error: Error) =>
				process.send!(
					{ failure: error.message.split('\n')[0].slice(0, 120) },
					() => process.disconnect()
				)
		);
	});
}
