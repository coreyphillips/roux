/** Exercise recovery using only the disposable owner, Core and LND. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStorage } from '../../src/storage';
import {
	captureLndRegtestCheckpoint,
	fundLndRegtestChannel
} from '../../src/lnd';
import { openingOptions, Session } from './lnd-scb/session';
import { lock, owner, persist } from './lnd-scb/owner-process';
import { exitProcess, IFixture } from './lnd-scb/exit-process';
import { exerciseOutages, outages, forks } from './lnd-scb/exit-outages';
import { exerciseRaces, races } from './lnd-scb/exit-races';

describe('Recover interrupted unilateral closes on stock LND', function () {
	this.timeout(900000);
	for (const mode of [
		'archive',
		'checkpoint',
		'lost-sweep',
		'lost-close',
		'before-close-send',
		'before-sweep-send',
		...races,
		...outages
	] as const) {
		it('restarts with ' + mode, async function () {
			if (
				process.env.ROUX_LND_EXIT_REGTEST !== '1' ||
				process.env.ROUX_LND_DELAY_REGTEST !== '1'
			)
				return this.skip();
			const {
				runExternalFundingRegtest
			} = require('../../node_modules/beignet/scripts/regtest-live/external-funding-lnd');
			const root = mkdtempSync(join(tmpdir(), 'roux-exit-'));
			const file = join(root, 'ledger.json');
			const requestId = randomBytes(32).toString('hex');
			const checkpoint =
				mode === 'checkpoint' ||
				mode === 'race-copies' ||
				mode === 'outage-restored' ||
				mode === 'fork-payout' ||
				mode === 'fork-deep-payout' ||
				mode === 'fork-resume-payout' ||
				mode === 'fork-prune-payout' ||
				mode === 'fork-prune-switch-payout';
			const effects: string[] = [];
			let session: Session;
			const selfFund = async (event: Session): Promise<string | null> => {
				session = event;
				if (checkpoint)
					return fundLndRegtestChannel(
						openingOptions(event, requestId),
						new FileStorage(file)
					);
				const writes: string[] = [];
				await owner(file, event, writes, 'saved-signed', requestId);
				assert.deepEqual(writes, [
					lock,
					persist,
					'signrawtransactionwithwallet'
				]);
				return null;
			};
			const onDelay = async (stage: string): Promise<void> => {
				if (stage === 'canceled')
					await captureLndRegtestCheckpoint(
						session.core,
						session.lnd,
						new FileStorage(file),
						requestId
					);
			};
			let done = false;
			const crashExit = async (fixture: IFixture): Promise<void> => {
				const outage = outages.find((candidate) => candidate === mode);
				if (outage) {
					await exerciseOutages(outage, file, session, fixture);
					done = true;
					return;
				}
				const race = races.find((candidate) => candidate === mode);
				if (race) {
					await exerciseRaces(race, file, session, fixture);
					done = true;
					return;
				}
				const run = (
					stop?: string,
					begin = false
				): ReturnType<typeof exitProcess> =>
					exitProcess(file, session, fixture, effects, stop, begin);
				const kill = async (stop: string): Promise<void> => {
					assert.equal(await run(stop, stop === 'reviewed'), 'killed');
					console.log({ mode, stop, effects: effects.length });
				};
				await kill('reviewed');
				if (mode === 'lost-sweep' || mode === 'lost-close') {
					if (mode === 'lost-close') await kill('sweep-signed');
					await kill(mode === 'lost-sweep' ? 'reply-sweep' : 'reply-close');
					await assert.rejects(run(), /Unknown signing outcome/);
					assert.deepEqual(
						effects,
						mode === 'lost-sweep' ? ['signPsbt'] : ['signPsbt', 'signPsbt']
					);
					done = true;
					return;
				}
				await kill('sweep-signed');
				if (mode === 'before-close-send') await fixture.mine(1);
				await kill('close-signed');
				await kill('ready');
				assert.deepEqual(effects, ['signPsbt', 'signPsbt']);
				if (mode === 'before-close-send') {
					await kill('publishing-close');
					await assert.rejects(run(), /Unknown close publication/);
					assert.deepEqual(effects, ['signPsbt', 'signPsbt']);
					done = true;
					return;
				}
				await kill('sent-close');
				assert.equal(await run(), 'close-mempool');
				await fixture.mine(1);
				const closeHeight = await session.core.rpc<number>('getblockcount');
				await kill('waiting');
				await fixture.mine(142);
				await kill('immature');
				assert.equal(await run(), 'immature');
				assert.deepEqual(effects, ['signPsbt', 'signPsbt', 'publish']);
				await fixture.mine(1);
				await kill('mature');
				if (mode === 'before-sweep-send') {
					await kill('publishing-sweep');
					await assert.rejects(run(), /Unknown sweep publication/);
					await fixture.replace(closeHeight);
					await assert.rejects(run(), /Competing chain history|Displaced/);
					assert.deepEqual(effects, ['signPsbt', 'signPsbt', 'publish']);
					done = true;
					return;
				}
				await kill('sent-sweep');
				assert.equal(await run(), 'sweep-mempool');
				await fixture.mine(1);
				await kill('complete');
				assert.equal(await run(), 'recovered');
				const height = checkpoint
					? closeHeight
					: await session.core.rpc<number>('getblockcount');
				await fixture.replace(height);
				await assert.rejects(run(), /Competing chain history|Displaced/);
				assert.deepEqual(effects, [
					'signPsbt',
					'signPsbt',
					'publish',
					'publish'
				]);
				done = true;
			};
			try {
				await runExternalFundingRegtest(undefined, {
					selfFund,
					recoveryFork: forks.find((item) => item === mode),
					crashExit,
					onDelay,
					...(checkpoint ? { delay: 'after-expiry' } : { deadline: 'after' }),
					expectedPayerCalls: [
						'claim',
						'persist',
						'sign',
						...(checkpoint ? ['publish'] : [])
					]
				});
				assert(done);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});
