/** Owner process loss with a signed copy outside the wallet. Regtest only. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAttempt } from '../../src/direct-funding/lnd-journal';
import {
	captureLndRegtestCheckpoint,
	fundLndRegtestChannel,
	ILndRegtestRecoveryStatus
} from '../../src/lnd';
import { FileStorage } from '../../src/storage';
import { recoverTestOpening } from './lnd-scb/late-close';
import { owner, lock, persist } from './lnd-scb/owner-process';
import { openingOptions, Session } from './lnd-scb/session';

interface IObservation {
	stage: 'held' | 'expired' | 'partial' | 'decision' | 'restarted' | 'deep';
	deadline: number;
	height: number;
	tip: string;
	channel: 'open' | 'canceled' | 'pending';
}

const cases = [
	['before', -1, 'saved-signed', 'signed'],
	['at', 0, 'before-sendrawtransaction', 'publishing'],
	['restart', 0, 'saved-signed', 'signed'],
	['after', 1, 'before-sendrawtransaction', 'publishing'],
	['mempool', 0, 'saved-submitted', 'submitted'],
	['shallow', 0, 'before-sendrawtransaction', 'publishing'],
	['sixth', -5, 'saved-signed', 'signed']
] as const;

describe('First funding confirmation around the LND deadline', function () {
	this.timeout(600000);
	for (const [deadline, offset, stop, lastStep] of cases) {
		it('checks deadline scenario ' + deadline, async function () {
			if (process.env.ROUX_LND_DELAY_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const dir = mkdtempSync(join(tmpdir(), 'roux-deadline-'));
			const file = join(dir, 'ledger.json');
			const ledger = (): FileStorage => new FileStorage(file);
			const requestId = randomBytes(32).toString('hex');
			const inPool = lastStep === 'submitted';
			const depth = deadline === 'shallow' || deadline === 'sixth' ? 6 : 1;
			const writes: string[] = [];
			const stages: string[] = [];
			let session: Session;
			let original: Buffer;
			let decision: ILndRegtestRecoveryStatus;
			const selfFund = async (event: Session): Promise<string | null> => {
				session = event;
				await owner(file, event, writes, stop, requestId);
				original = readFileSync(file);
				const attempt = loadAttempt(ledger(), requestId);
				assert.equal(attempt.state, lastStep);
				assert(attempt.hex && attempt.recovery?.backup);
				assert.equal(attempt.recovery.requiredConfs, depth);
				return inPool ? attempt.txid : null;
			};
			const onDeadline = async (event: IObservation): Promise<void> => {
				const { stage, channel, height, tip } = event;
				stages.push(stage);
				const summary = await owner(file, session, writes, 'restart');
				assert(summary);
				const { attempt, funding, status, checkpoint } = summary;
				const { core, lnd } = session;
				const txid = session.point.split(':')[0];
				assert.deepEqual(attempt, { requestId, txid, lastStep });
				assert.equal(checkpoint, null);
				assert.equal(status.height, height);
				assert.equal(status.tip, tip);
				assert.equal(status.expiryHeight, event.deadline);
				assert.deepEqual(status.spends, []);
				if (stage === 'held' || stage === 'expired') {
					assert.equal(
						height,
						event.deadline + (stage === 'expired' ? 0 : Math.min(0, offset) - 1)
					);
					assert.equal(funding.output, inPool ? 'mempool' : 'unknown');
					assert.equal(status.confirmations, 0);
					assert.equal(status.state, inPool ? 'expiry-near' : 'unresolved');
					const locks =
						await core.rpc<{ txid: string; vout: number }[]>('listlockunspent');
					if (!inPool)
						assert(
							locks.some((c) => c.txid + ':' + c.vout === session.payerPoint)
						);
				} else {
					assert.equal(funding.output, 'confirmed');
					assert.equal(
						status.confirmations,
						stage === 'partial'
							? 5
							: stage === 'deep' || deadline === 'sixth'
							? 6
							: 1
					);
					assert.equal(
						height - status.confirmations + 1,
						event.deadline + offset
					);
					assert.equal(
						status.state,
						channel === 'open'
							? 'open'
							: stage === 'partial'
							? 'expiry-near'
							: 'unresolved'
					);
					assert.equal(
						await core.rpc('getrawtransaction', [txid]),
						loadAttempt(ledger(), requestId).hex
					);
					if (stage === 'decision') decision = status;
					if (stage === 'restarted') assert.deepEqual(status, decision);
					if (stage === 'deep') {
						assert.equal(
							await core.rpc('getblockhash', [decision.height]),
							decision.tip
						);
						await rejectExit(session, ledger(), requestId, status);
					}
				}
				if (status.state !== 'open')
					await assert.rejects(
						captureLndRegtestCheckpoint(core, lnd, ledger(), requestId),
						/Invalid self-funding checkpoint/
					);
				for (const id of [requestId, randomBytes(32).toString('hex')])
					await assert.rejects(
						fundLndRegtestChannel(openingOptions(session, id), ledger()),
						/already attempted/
					);
				assert.deepEqual(readFileSync(file), original);
			};
			try {
				const expectedPayerCalls = ['claim', 'persist', 'sign'];
				if (inPool) expectedPayerCalls.push('publish');
				await runExternalFundingRegtest(undefined, {
					selfFund,
					deadline,
					onDeadline,
					expectedPayerCalls
				});
				const expected = [lock, persist, 'signrawtransactionwithwallet'];
				if (inPool) expected.push('sendrawtransaction');
				assert.deepEqual(writes, expected);
				assert.deepEqual(stages, [
					'held',
					...(deadline === 'after' ? ['expired'] : []),
					...(deadline === 'sixth' ? ['partial'] : []),
					'decision',
					'restarted',
					'deep'
				]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});

// A caller-supplied story about when cancellation happened cannot stand
// in for an observation saved while the transaction was unconfirmed.
async function rejectExit(
	session: Session,
	ledger: FileStorage,
	requestId: string,
	current: ILndRegtestRecoveryStatus
): Promise<void> {
	const tip = await session.core.rpc<string>('getblockhash', [
		current.expiryHeight
	]);
	let signatures = 0;
	await assert.rejects(
		recoverTestOpening(
			{
				destination: '',
				signPsbt: async (): Promise<string> => {
					signatures++;
					throw new Error('Unexpected recovery signing');
				}
			},
			ledger,
			openingOptions(session, requestId),
			{
				...current,
				state: 'canceled-unconfirmed',
				height: current.expiryHeight,
				tip,
				confirmations: 0
			}
		),
		/confirmed-after-cancellation/
	);
	assert.equal(signatures, 0);
}
