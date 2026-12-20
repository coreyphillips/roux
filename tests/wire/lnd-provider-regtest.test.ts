/** Only the provider child is terminated. Core and the stock LND stay up. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	fundLndRegtestChannel,
	getLndRegtestFundingStatus,
	listLndRegtestFundingAttempts
} from '../../src/lnd';
import { openingOptions, Session } from './lnd-scb/session';

const cases = [
	['reserved', 'reserved', 0, false],
	['claimed', 'reserved', 0, false],
	['accepted', 'negotiating', 0, true],
	['prepared', 'prepared', 0, true],
	['sent', 'prepared', 0, true],
	['committed', 'committed', 0, true],
	['signing', 'signing', 0, true],
	['after-sign', 'signing', 1, true],
	['signed', 'signed', 1, true],
	['delivered', 'signed', 1, true]
] as const;

describe('A provider process dies during a stock LND opening', function () {
	this.timeout(180000);
	for (const [stop, stage, signatures, locked] of cases) {
		it('checks provider recovery at ' + stop, async function () {
			if (process.env.ROUX_LND_PROVIDER_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-provider-'));
			const file = join(root, 'ledger.json');
			const ledger = (): FileStorage => new FileStorage(file);
			let inspected = false;
			let attempts = 0;
			const selfFund = async (event: Session): Promise<string> => {
				assert(inspected);
				assert.equal(stage, 'signed');
				assert.equal(attempts++, 0);
				const id = randomBytes(32).toString('hex');
				const options = openingOptions(event, id);
				const txid = await fundLndRegtestChannel(options, ledger());
				assert.equal(txid + ':0', event.point);
				assert.equal(
					(await getLndRegtestFundingStatus(event.core, ledger(), id)).output,
					'mempool'
				);
				await assert.rejects(
					fundLndRegtestChannel(options, ledger()),
					/already attempted/
				);
				await assert.rejects(
					fundLndRegtestChannel(
						openingOptions(event, randomBytes(32).toString('hex')),
						ledger()
					),
					/already attempted/
				);
				return txid;
			};
			try {
				await runExternalFundingRegtest(undefined, {
					recoverOffline: true,
					selfFund,
					expectedPayerCalls:
						stage === 'signed' ? ['claim', 'persist', 'sign', 'publish'] : [],
					providerCrash: {
						stop,
						inspected(result: unknown): void {
							assert(!inspected);
							assert.deepEqual(result, {
								stage,
								signatures,
								locked,
								deliveries: Number(stop === 'delivered')
							});
							assert.deepEqual(listLndRegtestFundingAttempts(ledger()), []);
							inspected = true;
						}
					}
				});
				assert(inspected);
				assert.equal(attempts, Number(stage === 'signed'));
				assert.equal(listLndRegtestFundingAttempts(ledger()).length, attempts);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
