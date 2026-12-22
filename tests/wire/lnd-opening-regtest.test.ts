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
	observeLndOpening
} from '../../src/lnd';
import { openingOptions, openingTerms, Session } from './lnd-scb/session';
import { readBackup } from './lnd-scb/reader';
import { FileStorage } from '../../src/storage';

type Observation = Pick<
	Session,
	'lnd' | 'evidence' | 'recipient' | 'provider' | 'point'
> & {
	phase: 'pending' | 'active';
};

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
			const observe = async (event: Observation): Promise<void> => {
				const result = await observeLndOpening(
					event.lnd,
					openingTerms(event),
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
			const selfFund = async (event: Session): Promise<string> => {
				const { lnd, evidence, providerSignedHex } = event;
				const core = {
					async rpc<T>(method: string, params?: unknown[]): Promise<T> {
						calls.push(method);
						const result = await event.core.rpc<T>(method, params);
						if (recoverOffline && method === 'sendrawtransaction')
							throw new Error('Simulated lost broadcast reply');
						return result;
					}
				};
				const options = openingOptions(
					{ ...event, core },
					randomBytes(32).toString('hex')
				);
				const approved = options.terms;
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
				if (!recoverOffline) {
					await assert.rejects(
						fund({
							approve: async (review): Promise<boolean> => {
								assert(Object.isFrozen(review));
								assert.equal(review.point, event.point);
								assert.equal(review.walletCostSat, 101000);
								assert.equal(review.requiredConfs, requireSix ? 6 : 1);
								assert(
									!(
										'lnd' in review ||
										'providerSignedHex' in review ||
										'backup' in review
									)
								);
								return false;
							}
						}),
						/not approved/
					);
					assert.deepEqual(listLndRegtestFundingAttempts(storage()), []);
				}
				assert(!calls.includes('lockunspent'));
				assert(!calls.includes('signrawtransactionwithwallet'));
				assert(!calls.includes('sendrawtransaction'));
				const id = event.point.split(':')[0];
				if (recoverOffline) {
					await assert.rejects(fund(), /lost broadcast reply/);
				} else {
					assert.equal(
						await fund({
							approve: async ({ requestId }): Promise<boolean> =>
								requestId === approved.requestId
						}),
						id
					);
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

	it('leaves no reservation if either input disappears during approval', async function () {
		if (process.env.ROUX_LND_OPENING_REGTEST !== '1') return this.skip();
		const {
			runExternalFundingRegtest
		} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
		const dir = mkdtempSync(join(tmpdir(), 'roux-approval-'));
		const ledger = new FileStorage(join(dir, 'ledger.json'));
		try {
			await runExternalFundingRegtest(undefined, {
				expectUnpublished: true,
				expectedPayerCalls: [],
				async selfFund(event: Session): Promise<null> {
					const tip = await event.core.rpc('getbestblockhash');
					for (const missing of ['payer', 'provider']) {
						const options = openingOptions(
							event,
							randomBytes(32).toString('hex')
						);
						let approved = false;
						options.approve = async (): Promise<boolean> => {
							approved = true;
							return true;
						};
						// Simulate a mempool spend during review with no new block.
						options.core = {
							async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
								if (approved && method === 'gettxout') {
									const payer =
										params[0] + ':' + params[1] === event.payerPoint;
									if (payer === (missing === 'payer')) return null as T;
								}
								return event.core.rpc<T>(method, params);
							}
						};
						await assert.rejects(
							fundLndRegtestChannel(options, ledger),
							/Missing, spent/
						);
						assert(approved);
						assert.equal(await event.core.rpc('getbestblockhash'), tip);
						assert.deepEqual(listLndRegtestFundingAttempts(ledger), []);
						assert.deepEqual(await event.core.rpc('listlockunspent'), []);
					}
					return null;
				}
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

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
