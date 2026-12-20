import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transaction } from 'bitcoinjs-lib';
import {
	fundLndRegtestChannel,
	getLndRegtestFundingStatus,
	getLndRegtestRecoveryStatus,
	listLndRegtestFundingAttempts,
	ILndRegtestFunding,
	IOpeningTerms,
	observeLndOpening
} from '../../src/lnd';
import { openingOptions, Session } from './lnd-scb/session';
import { readBackup } from './lnd-scb/reader';
import { FileStorage } from '../../src/storage';

interface IObservation extends Pick<ILndRegtestFunding, 'lnd' | 'evidence'> {
	phase: 'pending' | 'active';
	recipient: string;
	provider: string;
	point: string;
}

interface ISession
	extends IObservation,
		Pick<
			ILndRegtestFunding,
			'core' | 'providerSignedHex' | 'receiverCommitmentPoint'
		> {
	payerPoint: string;
}

function terms({ recipient, provider, point }: IObservation): IOpeningTerms {
	return {
		recipient,
		provider,
		point,
		capacitySat: 150000,
		localBalanceSat: 100000,
		maxReserveSat: 1500
	};
}

describe('Self-funding to stock LND from the owner’s Core wallet', function () {
	this.timeout(150_000);
	for (const mode of ['default', 'six', 'offline'] as const) {
		const recoverOffline = mode === 'offline';
		const requireSix = mode === 'six';
		const scenario = recoverOffline
			? 'restarts LND without its peer, loses the broadcast reply and sweeps the force close'
			: requireSix
			? 'stays pending at one confirmation and pays at the requested six'
			: 'checks both contributions, signs once and pays over the channel at one confirmation';
		it(scenario, async function () {
			if (process.env.ROUX_LND_OPENING_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const dir = mkdtempSync(join(tmpdir(), 'roux-self-funding-'));
			const storage = (): FileStorage =>
				new FileStorage(join(dir, 'ledger.json'));
			const phases: string[] = [];
			const keys = { start: { funding: 0, payment: 0 }, count: 4 };
			let recovery: () => ReturnType<typeof getLndRegtestRecoveryStatus>;
			let reconcile: () => ReturnType<typeof getLndRegtestFundingStatus>;
			const observe = async (event: IObservation): Promise<void> => {
				const result = await observeLndOpening(
					event.lnd,
					terms(event),
					event.evidence,
					keys
				);
				assert.deepEqual(result, {
					state: event.phase,
					point: event.point,
					localBalanceSat: 100000,
					reserveSat: 1500
				});
				if (event.phase === 'active') {
					const status = await reconcile();
					assert.equal(status.output, 'confirmed');
					assert.equal(status.confirmations, requireSix ? 6 : 1);
				}
				phases.push(event.phase);
			};
			const calls: string[] = [];
			const selfFund = async (event: ISession): Promise<string> => {
				const { lnd, evidence, providerSignedHex, payerPoint } = event;
				const approved = {
					...terms(event),
					payerPoint,
					maxMinerFeeSat: 1000,
					requestId: randomBytes(32).toString('hex'),
					expiresAtMs: Date.now() + 60000
				};
				const core = {
					async rpc<T>(method: string, params?: unknown[]): Promise<T> {
						calls.push(method);
						const result = await event.core.rpc<T>(method, params);
						if (recoverOffline && method === 'sendrawtransaction')
							throw new Error('Simulated lost broadcast reply');
						return result;
					}
				};
				const options = {
					receiverCommitmentPoint: event.receiverCommitmentPoint,
					readBackup,
					lnd,
					core,
					keys,
					terms: approved,
					evidence,
					providerSignedHex
				};
				const fund = (
					changes: Partial<ILndRegtestFunding> = {}
				): Promise<string> =>
					fundLndRegtestChannel({ ...options, ...changes }, storage());

				await assert.rejects(
					fund({ terms: { ...approved, maxMinerFeeSat: 999 } }),
					/fee/
				);
				await assert.rejects(
					fund({
						evidence: { ...evidence, fundingSignedHex: '00'.repeat(64) }
					}),
					/signature/
				);
				if (recoverOffline) {
					await assert.rejects(
						fund({ keys: { ...keys, count: 1 } }),
						/No matching local key/
					);
				}
				// The opening peer cannot substitute the initial commitment
				// point. The resulting delayed script must match our own backup.
				await assert.rejects(
					fund({ receiverCommitmentPoint: event.provider }),
					/delayed payout/
				);
				await assert.rejects(
					fund({
						readBackup: async (backup, key) => ({
							...(await readBackup(backup, key)),
							point: 'another:0'
						})
					}),
					/different opening/
				);
				await assert.rejects(
					fund({
						readBackup: async (backup, key) => {
							const fields = await readBackup(backup, key);
							const bytes = Buffer.from(fields.signature, 'hex');
							bytes[bytes.length - 1] ^= 1;
							return { ...fields, signature: bytes.toString('hex') };
						}
					}),
					/signature/
				);
				const altered = Transaction.fromHex(providerSignedHex);
				const sig = altered.ins[1].witness[0];
				sig[sig.length - 2] ^= 1;
				await assert.rejects(
					fund({ providerSignedHex: altered.toHex() }),
					/signature/
				);
				await assert.rejects(
					fundLndRegtestChannel(options, {
						saveWalletData: (): void => {},
						commitWalletData: (): void => {},
						loadWalletData: (): null => null
					}),
					/retain self-funding recovery data/
				);
				assert(!calls.includes('lockunspent'));
				assert(!calls.includes('signrawtransactionwithwallet'));
				assert(!calls.includes('sendrawtransaction'));
				const id = event.point.split(':')[0];
				if (recoverOffline) {
					await assert.rejects(fund(), /lost broadcast reply/);
				} else {
					assert.equal(await fund(), id);
				}
				// Reopen the ledger. Never sign again, even after an ambiguous RPC.
				await assert.rejects(fund(), /already attempted/);
				await assert.rejects(
					fund({
						terms: { ...approved, requestId: randomBytes(32).toString('hex') }
					}),
					/already attempted/
				);
				recovery = (): ReturnType<typeof getLndRegtestRecoveryStatus> =>
					getLndRegtestRecoveryStatus(core, lnd, storage(), approved.requestId);
				reconcile = (): ReturnType<typeof getLndRegtestFundingStatus> =>
					getLndRegtestFundingStatus(core, storage(), approved.requestId);
				assert.deepEqual(await reconcile(), {
					txid: id,
					output: 'mempool',
					confirmations: 0,
					lastStep: recoverOffline ? 'publishing' : 'submitted'
				});
				return id;
			};
			try {
				let checkedClose = false;
				await runExternalFundingRegtest(observe, {
					recoverOffline,
					requireSix,
					selfFund,
					onFundingSpent: async (closeId: string): Promise<void> => {
						const status = await recovery();
						assert.equal(status.state, 'funding-spent');
						assert.deepEqual(status.spends, [
							{ target: 'funding', txid: closeId, confirmations: 6 }
						]);
						checkedClose = true;
					}
				});
				assert.equal(checkedClose, recoverOffline);
				assert.deepEqual(
					phases,
					recoverOffline ? ['pending'] : ['pending', 'active']
				);
				assert.equal(
					calls.filter((method) => method === 'lockunspent').length,
					2
				);
				for (const method of [
					'signrawtransactionwithwallet',
					'testmempoolaccept',
					'sendrawtransaction'
				]) {
					assert.equal(calls.filter((name) => name === method).length, 1);
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}

	for (const boundary of ['signing', 'publishing'] as const) {
		it(
			'stops if another wallet client removes the coin lock before ' + boundary,
			async function () {
				if (process.env.ROUX_LND_OPENING_REGTEST !== '1') return this.skip();
				const {
					runExternalFundingRegtest
				} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
				const dir = mkdtempSync(join(tmpdir(), 'roux-unlocked-'));
				const ledger = new FileStorage(join(dir, 'ledger.json'));
				const selfFund = async (event: Session): Promise<null> => {
					const requestId = randomBytes(32).toString('hex');
					const options = openingOptions(event, requestId);
					const calls: string[] = [];
					let checks = 0;
					options.core = {
						async rpc<T>(method: string, params?: unknown[]): Promise<T> {
							if (
								method === 'listlockunspent' &&
								++checks === (boundary === 'signing' ? 1 : 2)
							) {
								// A separate client deliberately removes the disposable lock.
								const [id, n] = event.payerPoint.split(':');
								assert.equal(
									await event.core.rpc('lockunspent', [
										true,
										[{ txid: id, vout: Number(n) }]
									]),
									true
								);
							}
							if (
								[
									'lockunspent',
									'signrawtransactionwithwallet',
									'sendrawtransaction'
								].includes(method)
							)
								calls.push(method);
							return event.core.rpc<T>(method, params);
						}
					};
					await assert.rejects(
						fundLndRegtestChannel(options, ledger),
						/coin lock missing/
					);
					assert.deepEqual(listLndRegtestFundingAttempts(ledger), [
						{
							requestId,
							txid: event.point.split(':')[0],
							lastStep: boundary
						}
					]);
					await assert.rejects(
						fundLndRegtestChannel(options, ledger),
						/already attempted/
					);
					assert.deepEqual(calls, [
						'lockunspent',
						'lockunspent',
						...(boundary === 'publishing'
							? ['signrawtransactionwithwallet']
							: [])
					]);
					return null;
				};
				try {
					await runExternalFundingRegtest(undefined, {
						selfFund,
						recoverOffline: true,
						expectUnpublished: true
					});
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			}
		);
	}
});
