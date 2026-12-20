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
interface IMessage {
	method: string;
	params: unknown[];
	summary?: ISummary;
}

function owner(
	file: string,
	session: Session,
	writes: string[],
	stop: string,
	requestId?: string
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
			async ({ method, params, summary: result }: IMessage) => {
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
						writes.push(method);
					const reply = await core.rpc(method, params);
					child.send({ result: reply });
				} catch (error) {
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
			requestId
		});
	});
}

const lock = 'lockunspent';
const sign = 'signrawtransactionwithwallet';
const send = 'sendrawtransaction';
const cases = [
	['before-' + lock, 'reserved', []],
	['after-' + lock, 'reserved', [lock]],
	['before-' + sign, 'signing', [lock]],
	['after-' + sign, 'signing', [lock, sign]],
	['saved-signed', 'signed', [lock, sign]],
	['before-' + send, 'publishing', [lock, sign]],
	['after-' + send, 'publishing', [lock, sign, send]],
	['saved-submitted', 'submitted', [lock, sign, send]]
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
			const submitted = expected.length === 3;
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
				assert.deepEqual(writes, [lock, sign, send]);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
