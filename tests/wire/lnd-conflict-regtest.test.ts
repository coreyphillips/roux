import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	fundLndRegtestChannel,
	getLndRegtestFundingStatus,
	getLndRegtestRecoveryStatus,
	ILndRegtestFunding,
	ILndRegtestRecoveryStatus
} from '../../src/lnd';
import { openingOptions, Session } from './lnd-scb/session';

describe('Conflicting stock LND funding on regtest', function () {
	this.timeout(180000);
	for (const conflict of ['payer', 'provider'] as const) {
		const name =
			'follows the ' +
			conflict +
			' input across two forks without a second payment';
		it(name, async function () {
			if (process.env.ROUX_LND_CONFLICT_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-conflict-'));
			const ledger = (): FileStorage =>
				new FileStorage(join(root, 'ledger.json'));
			const requestId = randomBytes(32).toString('hex');
			const writes: string[] = [];
			const stages: string[] = [];
			let options: ILndRegtestFunding;
			const selfFund = async (event: Session): Promise<string> => {
				options = {
					...openingOptions(event, requestId),
					core: {
						async rpc<T>(method: string, params?: unknown[]): Promise<T> {
							if (
								[
									'signrawtransactionwithwallet',
									'lockunspent',
									'sendrawtransaction'
								].includes(method)
							)
								writes.push(method);
							return event.core.rpc<T>(method, params);
						}
					}
				};
				return fundLndRegtestChannel(options, ledger());
			};
			const onConflict = async (
				stage: string,
				alternate: string
			): Promise<void> => {
				stages.push(stage);
				const { core, lnd, terms } = options;
				const read = (
					prior?: ILndRegtestRecoveryStatus
				): Promise<ILndRegtestRecoveryStatus> =>
					getLndRegtestRecoveryStatus(core, lnd, ledger(), requestId, prior);
				const seen = await read();
				const original = await getLndRegtestFundingStatus(
					core,
					ledger(),
					requestId
				);
				assert.equal(seen.txid + ':0', terms.point);
				assert.equal(original.lastStep, 'submitted');
				if (stage.startsWith('conflict-')) {
					assert.equal(original.output, 'unknown');
					assert.equal(seen.state, 'conflicting-input');
					assert.deepEqual(seen.spends, [
						{
							target: conflict,
							txid: alternate,
							confirmations: stage === 'conflict-confirmed' ? 1 : 0
						}
					]);
				} else {
					assert.deepEqual(seen.spends, []);
					if (stage === 'funding-confirmed') {
						assert.equal(original.output, 'confirmed');
						assert.equal(seen.confirmations, 6);
						assert.equal(seen.state, 'open');
					} else {
						assert.equal(original.output, 'mempool');
						assert.equal(seen.confirmations, 0);
						assert.notEqual(seen.state, 'open');
					}
				}
				// Reload the immutable snapshot saved on the displaced branch.
				if (stage === 'conflict-confirmed' || stage === 'funding-confirmed') {
					ledger().saveWalletData('checkpoint', JSON.stringify(seen));
				} else {
					const saved = ledger().loadWalletData('checkpoint');
					assert(saved);
					const reviewed = await read(JSON.parse(saved));
					assert.equal(reviewed.state, 'reorged');
					assert.deepEqual(reviewed.spends, seen.spends);
				}
				for (const id of [requestId, randomBytes(32).toString('hex')]) {
					await assert.rejects(
						fundLndRegtestChannel(
							{ ...options, terms: { ...terms, requestId: id } },
							ledger()
						),
						/already attempted/
					);
				}
				assert.deepEqual(writes, [
					'lockunspent',
					'lockunspent',
					'signrawtransactionwithwallet',
					'sendrawtransaction'
				]);
			};
			try {
				await runExternalFundingRegtest(undefined, {
					conflict,
					selfFund,
					onConflict
				});
				assert.deepEqual(stages, [
					'conflict-confirmed',
					'conflict-mempool',
					'funding-confirmed',
					'funding-disconnected'
				]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
