import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	fundLndRegtestChannel,
	getLndRegtestRecoveryStatus,
	ILndRegtestFunding,
	IOpeningTerms
} from '../../src/lnd';
import { openingEndpoint } from '../../src/direct-funding/lnd-opening';
import { pendingWindow } from '../../src/direct-funding/lnd-recovery';
import { readBackup } from './lnd-scb/reader';
import { recoverTestOpening } from './lnd-scb/late-close';

type Session = Pick<
	ILndRegtestFunding,
	'lnd' | 'core' | 'providerSignedHex' | 'receiverCommitmentPoint' | 'evidence'
> &
	Pick<IOpeningTerms, 'point' | 'provider' | 'recipient'> & {
		payerPoint: string;
	};

describe('Delayed LND funding on the stock 2016-block clock', function () {
	this.timeout(600000);
	for (const delay of ['after-expiry', 'before-expiry'] as const) {
		it('recovers ' + delay, async function () {
			if (process.env.ROUX_LND_DELAY_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-delay-'));
			const ledger = (): FileStorage =>
				new FileStorage(join(root, 'ledger.json'));
			const requestId = randomBytes(32).toString('hex');
			let session: Pick<ILndRegtestFunding, 'core' | 'lnd' | 'terms'>;
			const marker = 'test:funding-cancellation:' + requestId;
			const read = (): ReturnType<typeof getLndRegtestRecoveryStatus> =>
				getLndRegtestRecoveryStatus(
					session.core,
					session.lnd,
					ledger(),
					requestId
				);
			const phases: string[] = [];
			const selfFund = async (event: Session): Promise<string> => {
				const {
					recipient,
					provider,
					point,
					payerPoint,
					core,
					lnd,
					receiverCommitmentPoint,
					providerSignedHex,
					evidence
				} = event;
				const terms = {
					recipient,
					provider,
					point,
					payerPoint,
					requestId,
					capacitySat: 150000,
					localBalanceSat: 100000,
					maxReserveSat: 1500,
					maxMinerFeeSat: 1000,
					expiresAtMs: Date.now() + 60000
				};
				session = { core, lnd, terms };
				const id = await fundLndRegtestChannel(
					{
						...session,
						receiverCommitmentPoint,
						providerSignedHex,
						evidence,
						readBackup,
						keys: { start: { funding: 0, payment: 0 }, count: 4 }
					},
					ledger()
				);
				assert.equal((await read()).state, 'waiting');
				return id;
			};
			const onDelay = async (stage: string): Promise<void> => {
				const status = await read();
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
					ledger().saveWalletData(
						marker,
						JSON.stringify({ ...status, point: session.terms.point })
					);
				} else {
					assert.equal(status.state, 'confirmed-after-cancellation');
				}
			};
			const recoverCanceled = async (
				wallet: Parameters<typeof recoverTestOpening>[0]
			): ReturnType<typeof recoverTestOpening> => {
				const saved = ledger().loadWalletData(marker);
				assert(saved);
				const canceled = JSON.parse(saved);
				assert.equal(canceled.point, session.terms.point);
				// Reorg or changed ancestry must stop before either signature.
				let signed = false;
				await assert.rejects(
					recoverTestOpening(
						{
							...wallet,
							signPsbt: async (): Promise<string> => {
								signed = true;
								throw new Error('Unexpected signing call');
							}
						},
						ledger(),
						session,
						{ ...canceled, tip: '00'.repeat(32) }
					),
					/cancellation block/
				);
				assert.equal(signed, false);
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
								'signed-test-exit'
						  ]
						: ['expiry-near']
				);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
