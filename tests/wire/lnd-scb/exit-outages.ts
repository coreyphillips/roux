/** Stop the disposable owner and nodes together. The provider stays offline. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FileStorage } from '../../../src/storage';
import {
	getLndRegtestRecoveryStatus,
	ILndRegtestRecoveryStatus,
	listLndRegtestFundingAttempts
} from '../../../src/lnd';
import type { Session } from './session';
import { exitProcess, IFixture } from './exit-process';
import { exercisePrunedScan, prunedCases } from './exit-prune';
import { exerciseRescan, resumable } from './exit-rescan';

export const forks = [
	...resumable,
	...prunedCases,
	'fork-close',
	'fork-payout',
	'fork-peer',
	'fork-input',
	'fork-extend',
	'fork-deep-provider',
	'fork-deep-payer',
	'fork-deep-peer',
	'fork-deep-early',
	'fork-deep-payout'
] as const;
export const outages = [
	...forks,
	'outage-missing',
	'outage-restored',
	'outage-components',
	'outage-signature'
] as const;
type Mode = (typeof outages)[number];
type Plan = Parameters<IFixture['outage']>[0];

export async function exerciseOutages(
	mode: Mode,
	file: string,
	session: Session,
	fixture: IFixture
): Promise<void> {
	const effects: string[] = [];
	const run = (): ReturnType<typeof exitProcess> =>
		exitProcess(file, session, fixture, effects);
	const snapshot = (): (() => void) => {
		const journal = readFileSync(file);
		const claims = readFileSync(fixture.walletFile);
		const calls = effects.length;
		return () => {
			assert(journal.equals(readFileSync(file)), 'Changed recovery journal');
			assert(
				claims.equals(readFileSync(fixture.walletFile)),
				'Changed wallet reservations'
			);
			assert.equal(effects.length, calls, 'Unexpected wallet action');
		};
	};
	let begin = true;
	const cut = async (
		step: string,
		scope: Plan['scope'] = 'both',
		mempool: Plan['mempool'] = 'restore'
	): Promise<void> => {
		const outage = async (stopOwner: Plan['stopOwner']): Promise<void> => {
			const unchanged = snapshot();
			await fixture.outage({
				scope,
				mempool,
				stopOwner,
				probe: async (unavailable) => {
					// A lost signature already blocks before either node is queried.
					const expected = {
						core: /Could not connect|Connection refused|Could not locate RPC credentials|Failed to connect/i,
						lnd: /ECONNREFUSED/,
						backend: /getinfo failed: HTTP 500/
					};
					await assert.rejects(
						run(),
						step === 'reply-close'
							? /Unknown signing outcome/
							: expected[unavailable]
					);
					unchanged();
				}
			});
			unchanged();
		};
		assert.equal(
			await exitProcess(file, session, fixture, effects, step, begin, {
				outage
			}),
			'killed'
		);
		begin = false;
		console.log({ mode, step, effects: effects.length });
	};

	if (mode.startsWith('fork-')) {
		const deep = mode.startsWith('fork-deep-');
		const prune = prunedCases.find((item) => item === mode);
		const resume = resumable.find((item) => item === mode);
		const input =
			mode === 'fork-input' ||
			mode === 'fork-deep-payer' ||
			mode === 'fork-deep-provider' ||
			mode === 'fork-resume-provider' ||
			mode === 'fork-prune-provider' ||
			mode === 'fork-prune-switch-provider';
		const payout =
			mode === 'fork-payout' ||
			mode === 'fork-deep-payout' ||
			mode === 'fork-resume-payout' ||
			mode === 'fork-prune-payout' ||
			mode === 'fork-prune-switch-payout';
		const status = (
			prior?: ILndRegtestRecoveryStatus
		): Promise<ILndRegtestRecoveryStatus> => {
			const storage = new FileStorage(file);
			const [attempt] = listLndRegtestFundingAttempts(storage);
			return getLndRegtestRecoveryStatus(
				session.core,
				session.lnd,
				storage,
				attempt.requestId,
				prior
			);
		};
		let prior: ILndRegtestRecoveryStatus | undefined;
		if (input) {
			if (deep || resume || prune) {
				if (!deep) await fixture.mine(200);
				await fixture.mine(deep ? 18 : 100);
				prior = await status();
				assert.equal(prior.confirmations, deep ? 24 : 306);
			}
			await cut('reviewed');
		} else {
			assert.equal(
				await exitProcess(file, session, fixture, effects, undefined, true),
				'close-mempool'
			);
			begin = false;
			await fixture.mine(1);
			if (payout) {
				assert.equal(await run(), 'immature');
				await fixture.mine(143);
				assert.equal(await run(), 'sweep-mempool');
				await fixture.mine(1);
			}
			if (deep) await fixture.mine(23);
			if (resume || prune) {
				await fixture.mine(200);
				await fixture.mine(105);
			}
			await cut(payout ? 'complete' : 'waiting');
		}
		const calls = ['signPsbt', 'signPsbt', 'publish'];
		if (mode === 'fork-extend') {
			assert.equal(await run(), 'immature');
			await fixture.mine(142);
			assert.equal(await run(), 'sweep-mempool');
			await fixture.mine(1);
			assert.equal(await run(), 'recovered');
			assert.deepEqual(effects, [...calls, 'publish']);
			return;
		}
		assert.deepEqual(
			effects,
			input ? [] : payout ? [...calls, 'publish'] : calls
		);
		const unchanged = snapshot();
		if (prune)
			return exercisePrunedScan(
				prune,
				file,
				session,
				fixture,
				effects,
				unchanged,
				prior
			);
		if (resume)
			return exerciseRescan(
				resume,
				file,
				session,
				fixture,
				effects,
				unchanged,
				prior
			);
		// Derive the expected block independently of the miner. Never send
		// its height or the competitor's transaction ID to the owner.
		const expectedDepth: Partial<Record<Mode, number>> = {
			'fork-peer': 2,
			'fork-input': 7,
			'fork-deep-provider': 21,
			'fork-deep-payer': 27,
			'fork-deep-peer': 20,
			'fork-deep-early': 26
		};
		const depth = expectedDepth[mode];
		if (depth) {
			const best = await session.core.rpc<number>('getblockcount');
			const height = best - depth + 1;
			const hash = await session.core.rpc<string>('getblockhash', [height]);
			const { tx } = await session.core.rpc<{ tx: string[] }>('getblock', [
				hash,
				1
			]);
			assert.equal(tx.length, 2);
			assert(/^[0-9a-f]{64}$/.test(tx[1]));
			const target = mode === 'fork-deep-payer' ? 'payer' : 'provider';
			const subject = input ? target + ' input' : 'close spend';
			for (const confirmations of [depth, depth + 1]) {
				if (confirmations > depth) await fixture.mine(1);
				if (prior) {
					// With no saved observation the ordinary twelve-block
					// lookup cannot see this transaction.
					assert.deepEqual((await status()).spends, []);
					const review = await status(prior);
					assert.equal(review.state, 'reorged');
					assert.deepEqual(review.spends, [
						{ target, txid: tx[1], confirmations }
					]);
				}
				const message =
					'Competing ' +
					subject +
					' at ' +
					height +
					' depth ' +
					confirmations +
					' ' +
					tx[1];
				await assert.rejects(run(), { message });
				unchanged();
			}
			if (mode === 'fork-deep-provider') {
				// The replacement branch now has 26 blocks. Cross the
				// rescan limit without changing the original observation.
				await fixture.mine(200);
				await fixture.mine(63);
				await assert.rejects(status(prior), /Incomplete recovery history/);
				await assert.rejects(run(), /Incomplete recovery history/);
				unchanged();
				console.log({ mode, replacementBlocks: 289, result: 'blocked' });
			}
		} else {
			const reason = payout
				? /Displaced payout block/
				: /Displaced close block/;
			await assert.rejects(run(), reason);
			unchanged();
			await fixture.mine(1);
			await assert.rejects(run(), reason);
			unchanged();
		}
		return;
	}

	if (mode === 'outage-signature') {
		await cut('reply-close');
		await assert.rejects(run(), /Unknown signing outcome/);
		assert.deepEqual(effects, ['signPsbt', 'signPsbt']);
		return;
	}
	if (mode === 'outage-components') {
		await cut('reviewed', 'lnd');
		await cut('ready', 'core');
		await fixture.mine(1);
	} else await cut('sweep-signed');
	const missing = mode === 'outage-missing';
	const publish = async (kind: 'close' | 'sweep'): Promise<void> => {
		await cut('sent-' + kind, 'both', missing ? 'empty' : 'restore');
		const unchanged = snapshot();
		if (missing) {
			const unknown = new RegExp('Unknown ' + kind + ' publication');
			await assert.rejects(run(), unknown);
			await assert.rejects(run(), unknown);
			unchanged();
			// The independent test miner has the original bytes. No owner
			// signs or submits anything while the transaction is missing.
			await fixture.includeMissing(kind);
		} else {
			assert.equal(await run(), kind + '-mempool');
			await fixture.mine(1);
		}
		unchanged();
	};
	await publish('close');
	assert.deepEqual(effects, ['signPsbt', 'signPsbt', 'publish']);
	await cut('waiting');
	await fixture.mine(142);
	assert.equal(await run(), 'immature');
	await fixture.mine(1);
	await publish('sweep');
	await cut('complete');
	assert.equal(await run(), 'recovered');
	assert.deepEqual(effects, ['signPsbt', 'signPsbt', 'publish', 'publish']);
}
