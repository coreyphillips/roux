import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	captureLndRegtestCheckpoint,
	loadLndRegtestCheckpoint,
	fundLndRegtestChannel,
	getLndRegtestRecoveryStatus,
	ILndRegtestRecoveryStatus,
	ILndRegtestFunding
} from '../../src/lnd';
import { openingEndpoint } from '../../src/direct-funding/lnd-opening';
import { pendingWindow } from '../../src/direct-funding/lnd-recovery';
import { openingOptions, Session } from './lnd-scb/session';
import { recoverTestOpening } from './lnd-scb/late-close';

describe('Delayed LND funding on the stock 2016-block clock', function () {
	this.timeout(600000);
	for (const scenario of ['after-expiry', 'before-expiry', 'reorg'] as const) {
		const reorgCancellation = scenario === 'reorg';
		const delay = reorgCancellation ? 'after-expiry' : scenario;
		const name = reorgCancellation
			? 'blocks recovery after a cancellation reorg'
			: 'recovers ' + delay;
		it(name, async function () {
			if (process.env.ROUX_LND_DELAY_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-delay-'));
			const ledger = (): FileStorage =>
				new FileStorage(join(root, 'ledger.json'));
			const requestId = randomBytes(32).toString('hex');
			let session: Pick<ILndRegtestFunding, 'core' | 'lnd' | 'terms'>;

			const read = (
				checkpoint?: ILndRegtestRecoveryStatus
			): ReturnType<typeof getLndRegtestRecoveryStatus> =>
				getLndRegtestRecoveryStatus(
					session.core,
					session.lnd,
					ledger(),
					requestId,
					checkpoint
				);
			const phases: string[] = [];
			const selfFund = async (event: Session): Promise<string> => {
				const options = openingOptions(event, requestId);
				session = options;
				const id = await fundLndRegtestChannel(options, ledger());
				assert.equal((await read()).state, 'waiting');
				return id;
			};
			const cancellation = (): ILndRegtestRecoveryStatus => {
				const canceled = loadLndRegtestCheckpoint(ledger(), requestId);
				assert(canceled);
				assert.equal(canceled.txid + ':0', session.terms.point);
				return canceled;
			};
			const expectBlocked = async (
				checkpoint: ILndRegtestRecoveryStatus
			): Promise<void> => {
				let signed = false;
				await assert.rejects(
					recoverTestOpening(
						{
							destination: '',
							signPsbt: async (): Promise<string> => {
								signed = true;
								throw new Error('Unexpected signing call');
							}
						},
						ledger(),
						session,
						checkpoint
					),
					/cancellation block|Checkpoint differs/
				);
				assert.equal(signed, false);
			};
			const onDelay = async (stage: string): Promise<void> => {
				const late = stage === 'confirmed' || stage === 'reorged';
				const status = await read(late ? cancellation() : undefined);
				phases.push(status.state);
				if (stage === 'warning') {
					assert.equal(status.state, 'expiry-near');
					assert.equal(status.expiryHeight - status.height, 144);
					await assert.rejects(
						pendingWindow(
							openingEndpoint(session.lnd),
							session.terms,
							status.tip
						),
						/insufficient LND funding window/
					);
				} else if (stage === 'canceled') {
					assert.equal(status.state, 'canceled-unconfirmed');
					assert.deepEqual(
						await captureLndRegtestCheckpoint(
							session.core,
							session.lnd,
							ledger(),
							requestId
						),
						status
					);
					await assert.rejects(
						captureLndRegtestCheckpoint(
							session.core,
							session.lnd,
							ledger(),
							requestId
						),
						/already retained/
					);
				} else if (stage === 'reorged') {
					assert.equal(status.state, 'reorged');
					assert.equal(status.confirmations, 7);
					await expectBlocked(cancellation());
				} else {
					assert.deepEqual(await read(), status);
					assert.equal(status.state, 'confirmed-after-cancellation');
				}
			};
			const recoverCanceled = async (
				wallet: Parameters<typeof recoverTestOpening>[0]
			): ReturnType<typeof recoverTestOpening> => {
				const canceled = cancellation();
				await expectBlocked({ ...canceled, tip: '00'.repeat(32) });
				const result = await recoverTestOpening(
					wallet,
					ledger(),
					session,
					canceled
				);
				phases.push('signed-test-exit');
				return result;
			};
			try {
				await runExternalFundingRegtest(undefined, {
					selfFund,
					delay,
					reorgCancellation,
					onDelay,
					recoverCanceled
				});
				assert.deepEqual(
					phases,
					delay === 'after-expiry'
						? [
								'expiry-near',
								'canceled-unconfirmed',
								'confirmed-after-cancellation',
								reorgCancellation ? 'reorged' : 'signed-test-exit'
						  ]
						: ['expiry-near']
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
