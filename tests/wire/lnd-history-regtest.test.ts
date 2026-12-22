/** The owner dies after signing and returns only after six confirmations.
 * No cancellation observation or checkpoint reaches the owner in between. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import { archivedExit } from './lnd-scb/late-close';
import { lock, owner, persist } from './lnd-scb/owner-process';
import { Session } from './lnd-scb/session';

describe('Recovery from the original stock LND archive', function () {
	this.timeout(600000);
	for (const scenario of [
		'after',
		'shallow',
		'fork',
		'before',
		'at'
	] as const) {
		it('checks history for ' + scenario, async function () {
			if (process.env.ROUX_LND_DELAY_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const dir = mkdtempSync(join(tmpdir(), 'roux-history-test-'));
			const file = join(dir, 'ledger.json');
			const writes: string[] = [];
			let session: Session;
			let original: Buffer;
			let signatures = 0;
			let outcome: 'open' | 'swept' | 'fork' | undefined;
			const selfFund = async (event: Session): Promise<null> => {
				session = event;
				await owner(
					file,
					event,
					writes,
					'saved-signed',
					randomBytes(32).toString('hex')
				);
				original = readFileSync(file);
				return null;
			};
			type Recover = ReturnType<typeof archivedExit>;
			type Review = (
				wallet: Parameters<Recover>[0]
			) => Promise<Awaited<ReturnType<Recover>> | null>;
			const inspectHistory = (fd: number): Review | undefined => {
				const read = (): Recover =>
					archivedExit(fd, new FileStorage(file), session);
				let recover: Recover;
				try {
					recover = read();
				} catch (err) {
					if (scenario !== 'before' && scenario !== 'at') throw err;
					assert.match(String(err), /No verified pending channel history/);
					outcome = 'open';
					return undefined;
				}
				return async (wallet: Parameters<Recover>[0]) => {
					const summary = await owner(file, session, writes, 'restart');
					assert(summary);
					assert.equal(summary.attempt.lastStep, 'signed');
					assert.equal(summary.checkpoint, null);
					assert.equal(summary.funding.output, 'confirmed');
					assert.equal(summary.status.state, 'unresolved');
					assert.equal(
						summary.status.confirmations,
						scenario === 'fork' ? 7 : 6
					);
					const checked = {
						destination: wallet.destination,
						signPsbt: async (packet: string): Promise<string> => {
							signatures++;
							return wallet.signPsbt(packet);
						}
					};
					const result = recover(checked);
					await assert.rejects(recover(checked), /Archive review already used/);
					if (scenario === 'fork') {
						await assert.rejects(result, /Competing chain history/);
						outcome = 'fork';
						return null;
					}
					const signed = await result;
					outcome = 'swept';
					return signed;
				};
			};
			try {
				await runExternalFundingRegtest(undefined, {
					selfFund,
					inspectHistory,
					deadline: scenario === 'fork' ? 'after' : scenario,
					reorgCancellation: scenario === 'fork',
					expectedPayerCalls: ['claim', 'persist', 'sign']
				});
				assert(outcome);
				assert.equal(signatures, outcome === 'swept' ? 2 : 0);
				assert.deepEqual(writes, [
					lock,
					persist,
					'signrawtransactionwithwallet'
				]);
				assert.deepEqual(readFileSync(file), original!);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	}
});
