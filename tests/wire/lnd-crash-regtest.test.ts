import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	fundLndRegtestChannel,
	getLndRegtestFundingStatus,
	ILndRegtestRecoveryStatus,
	listLndRegtestFundingAttempts,
	loadLndRegtestCheckpoint
} from '../../src/lnd';
import { loadAttempt } from '../../src/direct-funding/lnd-journal';
import { openingOptions, Session } from './lnd-scb/session';

interface ISummary {
	attempt: ReturnType<typeof listLndRegtestFundingAttempts>[number];
	funding: Awaited<ReturnType<typeof getLndRegtestFundingStatus>>;
	status: ILndRegtestRecoveryStatus;
	checkpoint: ILndRegtestRecoveryStatus | null;
}
interface IRacer {
	atWallet: boolean;
	outcome?: 'submitted' | 'blocked' | 'killed';
	ready: () => Promise<void>;
}

interface IMessage {
	outcome?: IRacer['outcome'];
	method: string;
	params: unknown[];
	summary?: ISummary;
}

function owner(
	file: string,
	session: Session,
	writes: string[],
	stop: string,
	requestId?: string,
	racer?: IRacer
): Promise<ISummary | undefined> {
	const { core, ...opening } = session;
	return new Promise((resolve, reject) => {
		const child = fork(join(__dirname, 'lnd-scb/crash-owner.ts'), [], {
			execArgv: ['--no-strip-types', '-r', 'ts-node/register/transpile-only'],
			serialization: 'advanced'
		});
		const timeout = setTimeout(() => {
			timedOut = true;
			child.kill('SIGKILL');
		}, 60000);
		let summary: ISummary | undefined;
		let timedOut = false;

		child.on('error', reject);
		child.on('exit', (code, signal) => {
			clearTimeout(timeout);
			if (timedOut) return reject(new Error('Timed out waiting for owner'));
			if (racer) {
				if (signal === 'SIGKILL' && stop !== 'complete')
					racer.outcome = 'killed';
				else if (code !== 0 || !racer.outcome)
					return reject(new Error('Unexpected race exit ' + (signal ?? code)));
				return resolve(undefined);
			}
			if (stop === 'restart' ? code === 0 && summary : signal === 'SIGKILL')
				resolve(summary);
			else
				reject(
					new Error(
						'Unexpected owner exit at ' + stop + ': ' + (signal ?? code)
					)
				);
		});
		child.on(
			'message',
			async ({ method, params, summary: result, outcome }: IMessage) => {
				if (outcome && racer) {
					racer.outcome = outcome;
					return;
				}
				if (result) {
					summary = result;
					return;
				}
				try {
					if (
						[
							'lockunspent',
							'signrawtransactionwithwallet',
							'sendrawtransaction'
						].includes(method)
					)
						writes.push(
							method === lock && params[2] === true ? persist : method
						);
					if (racer?.atWallet && method === lock && params[2] === false)
						await racer.ready();
					const reply = await core.rpc(method, params);
					// Hold each process at its last tip check before reservation.
					if (
						racer &&
						!racer.atWallet &&
						method === 'getbestblockhash' &&
						writes.length === 0
					)
						await racer.ready();
					child.send({ result: reply });
				} catch (error) {
					if (
						racer &&
						method === lock &&
						params[2] === false &&
						/output already locked/.test(error.message)
					) {
						child.send({ failed: true });
						return;
					}
					reject(error);
					child.kill('SIGKILL');
				}
			}
		);
		child.send({
			file,
			stop,
			lnd: session.lnd,
			opening: requestId ? opening : undefined,
			racing: !!racer,
			requestId
		});
	});
}

const lock = 'lockunspent';
const persist = 'persist-lock';
const sign = 'signrawtransactionwithwallet';
const send = 'sendrawtransaction';
const cases = [
	['before-' + lock, 'reserved', []],
	['after-' + lock, 'reserved', [lock]],
	['after-' + persist, 'reserved', [lock, persist]],
	['before-' + sign, 'signing', [lock, persist]],
	['after-' + sign, 'signing', [lock, persist, sign]],
	['saved-signed', 'signed', [lock, persist, sign]],
	['before-' + send, 'publishing', [lock, persist, sign]],
	['after-' + send, 'publishing', [lock, persist, sign, send]],
	['saved-submitted', 'submitted', [lock, persist, sign, send]]
] as const;

describe('Owner process interruption with stock LND', function () {
	this.timeout(600000);
	for (const [boundary, lastStep, expected] of cases) {
		it('reconciles ' + boundary, async function () {
			if (process.env.ROUX_LND_CRASH_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-crash-'));
			const file = join(root, 'ledger.json');
			const requestId = randomBytes(32).toString('hex');
			const submitted = expected.length === 4;
			const writes: string[] = [];
			const selfFund = async (event: Session): Promise<string | null> => {
				await owner(file, event, writes, boundary, requestId);
				const bytes = readFileSync(file);
				const saved = await owner(file, event, writes, 'restart');
				assert(saved);
				const txid = event.point.split(':')[0];
				assert.deepEqual(saved.attempt, { requestId, txid, lastStep });
				assert.equal(saved.funding.output, submitted ? 'mempool' : 'unknown');
				assert.equal(saved.status.state, submitted ? 'waiting' : 'unresolved');
				const ledger = new FileStorage(file);
				const attempt = loadAttempt(ledger, requestId);
				assert(attempt.recovery?.backup);
				assert.equal(
					!!attempt.hex,
					['signed', 'publishing', 'submitted'].includes(lastStep)
				);
				if (attempt.hex && submitted)
					assert.equal(
						await event.core.rpc('getrawtransaction', [txid]),
						attempt.hex
					);
				const locked =
					await event.core.rpc<{ txid: string; vout: number }[]>(
						'listlockunspent'
					);
				if (!submitted)
					assert.equal(
						locked.some(
							(coin) => coin.txid + ':' + coin.vout === event.payerPoint
						),
						expected.length > 0
					);
				for (const id of [requestId, randomBytes(32).toString('hex')]) {
					await assert.rejects(
						fundLndRegtestChannel(openingOptions(event, id), ledger),
						/already attempted/
					);
				}
				assert.deepEqual(readFileSync(file), bytes);
				assert.deepEqual(writes, expected);
				return submitted ? txid : null;
			};
			try {
				await runExternalFundingRegtest(undefined, {
					selfFund,
					recoverOffline: true,
					expectUnpublished: !submitted
				});
				assert.deepEqual(writes, expected);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	// Signing races use two different pending channels. The two owner
	// processes stay live until the winner completes or dies at the boundary.
	const races = [
		[
			'same request',
			'complete',
			'submitted',
			['claim', 'persist', 'sign', 'publish']
		],
		['different requests', 'saved-reserved', 'reserved', []],
		[
			'different requests',
			'after-' + sign,
			'signing',
			['claim', 'persist', 'sign']
		],
		[
			'different requests',
			'after-' + send,
			'publishing',
			['claim', 'persist', 'sign', 'publish']
		],
		[
			'separate ledgers',
			'after-' + sign,
			'signing',
			['claim', 'claim', 'persist', 'sign']
		]
	] as const;
	for (const [scenario, stop, lastStep, expectedPayerCalls] of races) {
		it('races ' + scenario + ' at ' + stop, async function () {
			if (process.env.ROUX_LND_CRASH_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-race-'));
			const shared = scenario !== 'separate ledgers';
			const published = lastStep === 'submitted' || lastStep === 'publishing';
			const selfFund = async (
				primary: Session,
				competing?: Session
			): Promise<string | null> => {
				assert.equal(!!competing, lastStep === 'signing');
				const openings = [primary, competing ?? primary];
				if (competing) {
					assert.notEqual(primary.point, competing.point);
					assert.equal(primary.payerPoint, competing.payerPoint);
					assert.notEqual(primary.provider, competing.provider);
				}
				const files = [
					join(root, 'ledger.json'),
					join(root, shared ? 'ledger.json' : 'other.json')
				];
				const ids = files.map(() => randomBytes(32).toString('hex'));
				if (scenario === 'same request') ids[1] = ids[0];
				let waiting = 0;
				let release: () => void;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				const ready = (): Promise<void> => {
					if (++waiting === 2) release();
					return gate;
				};
				const racers: IRacer[] = files.map(() => ({
					ready,
					atWallet: !shared
				}));
				const writes: string[][] = [[], []];
				await Promise.all(
					racers.map((racer, i) =>
						owner(files[i], openings[i], writes[i], stop, ids[i], racer)
					)
				);
				assert.equal(waiting, 2);
				const winner = racers.findIndex((racer) => racer.outcome !== 'blocked');
				assert(winner >= 0);
				const other = 1 - winner;
				assert.equal(
					racers[winner].outcome,
					stop === 'complete' ? 'submitted' : 'killed'
				);
				assert.equal(racers[other].outcome, 'blocked');
				assert.deepEqual(writes[other], shared ? [] : [lock]);
				const event = openings[winner];
				const file = files[winner];
				const bytes = readFileSync(file);
				const observed = await owner(file, event, writes[winner], 'restart');
				assert(observed);
				const txid = event.point.split(':')[0];
				assert.deepEqual(observed.attempt, {
					requestId: ids[winner],
					txid,
					lastStep
				});
				assert.equal(
					observed.funding.output,
					published ? 'mempool' : 'unknown'
				);
				if (published)
					assert.equal(
						loadAttempt(new FileStorage(file), ids[winner]).hex,
						await event.core.rpc('getrawtransaction', [txid])
					);
				if (!shared)
					assert.deepEqual(
						listLndRegtestFundingAttempts(new FileStorage(files[other])),
						[
							{
								requestId: ids[other],
								txid: openings[other].point.split(':')[0],
								lastStep: 'reserved'
							}
						]
					);
				for (const id of [ids[other], randomBytes(32).toString('hex')])
					await assert.rejects(
						fundLndRegtestChannel(
							openingOptions(openings[other], id),
							new FileStorage(file)
						),
						/already attempted/
					);
				assert.deepEqual(readFileSync(file), bytes);
				return published ? txid : null;
			};
			try {
				await runExternalFundingRegtest(undefined, {
					selfFund,
					recoverOffline: true,
					expectUnpublished: !published,
					checkPersistentLock: lastStep === 'signing',
					competingOpening: lastStep === 'signing',
					expectedPayerCalls
				});
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	for (const missed of [true, false]) {
		const name = missed
			? 'leaves missed cancellation unresolved'
			: 'keeps a cancellation checkpoint through process death';
		it(name, async function () {
			if (process.env.ROUX_LND_CRASH_REGTEST !== '1') return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-owner-'));
			const file = join(root, 'ledger.json');
			const requestId = randomBytes(32).toString('hex');
			const writes: string[] = [];
			const store = new FileStorage(file);
			let session: Session;
			const stops: string[] = [];
			const interrupt = async (stage: string): Promise<void> => {
				await owner(file, session, writes, stage);
				stops.push(stage);
			};
			const selfFund = async (event: Session): Promise<string> => {
				session = event;
				await owner(file, event, writes, 'saved-submitted', requestId);
				return event.point.split(':')[0];
			};
			const onDelay = async (stage: string): Promise<void> => {
				if (stage === 'canceled' && !missed) {
					await interrupt('before-checkpoint');
					assert.equal(loadLndRegtestCheckpoint(store, requestId), null);
					await interrupt('after-checkpoint');
					assert.equal(
						loadLndRegtestCheckpoint(store, requestId)?.state,
						'canceled-unconfirmed'
					);
				}
				if (stage === 'confirmed') {
					const ledger = readFileSync(file);
					const summary = await owner(file, session, writes, 'restart');
					assert(summary);
					assert.equal(summary.attempt.requestId, requestId);
					assert.equal(summary.funding.confirmations, 6);
					assert.equal(
						summary.status.state,
						missed ? 'unresolved' : 'confirmed-after-cancellation'
					);
					assert.equal(summary.checkpoint === null, missed);
					assert.deepEqual(readFileSync(file), ledger);
					stops.push('restart');
				}
			};
			try {
				await runExternalFundingRegtest(undefined, {
					selfFund,
					delay: 'after-expiry',
					beforeCancellation: () => interrupt('before-cancellation'),
					onDelay
				});
				assert.deepEqual(
					stops,
					missed
						? ['before-cancellation', 'restart']
						: [
								'before-cancellation',
								'before-checkpoint',
								'after-checkpoint',
								'restart'
						  ]
				);
				assert.deepEqual(writes, [lock, persist, sign, send]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
