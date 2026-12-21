/** Stop the disposable owner and nodes together. The provider stays offline. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Session } from './session';
import { exitProcess, IFixture } from './exit-process';

export const outages = [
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
