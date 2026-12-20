/** Both children read the same evidence and prepare the same conditional
 * write. Only FileStorage arbitrates the action. The parent audits RPCs. */
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import type { Session } from './session';
import type { Stage } from './exit-journal';
import { exitProcess, IFixture } from './exit-process';

export const races = [
	'race-in-flight',
	'race-shared',
	'race-copies',
	'race-lost-sweep',
	'race-lost-close',
	'race-before-close',
	'race-before-sweep'
] as const;
type Race = (typeof races)[number];

function gate(): { wait: Promise<void>; release: () => void } {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { wait, release };
}

export async function exerciseRaces(
	mode: Race,
	initial: string,
	session: Session,
	fixture: IFixture
): Promise<void> {
	if (mode === 'race-in-flight')
		return probePendingReplies(initial, session, fixture);
	const copies = [
		'race-copies',
		'race-lost-close',
		'race-before-sweep'
	].includes(mode);
	const stagger = mode !== 'race-shared' && mode !== 'race-copies';
	let file = initial;
	const observers: string[] = [];
	const run = (stop?: string): ReturnType<typeof exitProcess> =>
		exitProcess(file, session, fixture, observers, stop);
	const race = async (
		at: Stage,
		stop: string,
		expected: string[]
	): Promise<void> => {
		const files = [file, file];
		if (copies) {
			files[1] = initial + '.' + at;
			copyFileSync(file, files[1]);
		}
		const start = gate();
		const exited = gate();
		const effects: string[][] = [[], []];
		let waiting = 0;
		const results = await Promise.allSettled(
			files.map(async (path, i) => {
				try {
					return await exitProcess(
						path,
						session,
						fixture,
						effects[i],
						stop,
						at === 'reviewed',
						{
							at,
							ready: async () => {
								if (++waiting === 2) start.release();
								await start.wait;
								// For the stale resume, hold the second process until
								// the first process has actually exited via SIGKILL.
								if (stagger && i === 1) await exited.wait;
							}
						}
					);
				} finally {
					// Never strand a peer if a child fails before the barrier.
					start.release();
					if (i === 0) exited.release();
				}
			})
		);
		const conflict = 'Lost recovery claim in ' + (copies ? 'wallet' : 'owner');
		const outcomes = results.map((r) =>
			r.status === 'fulfilled' ? r.value : r.reason.message
		);
		assert.deepEqual(outcomes.slice().sort(), [conflict, 'killed'].sort());
		assert.equal(waiting, 2);
		const winner = outcomes.indexOf('killed');
		if (stagger) assert.equal(winner, 0);
		assert.deepEqual(effects[1 - winner], []);
		assert.deepEqual(effects[winner], expected);
		file = files[winner];
		console.log({ mode, at, stop, conflict, winner });
	};

	await race('reviewed', 'reviewed', []);
	for (const role of ['sweep', 'close'] as const) {
		const lost = mode === 'race-lost-' + role;
		await race(`signing-${role}`, lost ? 'reply-' + role : role + '-signed', [
			'signPsbt'
		]);
		if (lost) {
			await assert.rejects(run(), /Unknown signing outcome/);
			assert.deepEqual(observers, []);
			return;
		}
	}
	assert.equal(await run('ready'), 'killed');
	const broadcast = async (kind: 'close' | 'sweep'): Promise<boolean> => {
		const before = mode === 'race-before-' + kind;
		await race(
			`publishing-${kind}`,
			before ? 'publishing-' + kind : 'sent-' + kind,
			before ? [] : ['publish']
		);
		if (before) {
			await assert.rejects(
				run(),
				new RegExp('Unknown ' + kind + ' publication')
			);
			assert.deepEqual(observers, []);
			return false;
		}
		assert.equal(await run(), kind + '-mempool');
		await fixture.mine(1);
		return true;
	};
	if (!(await broadcast('close'))) return;
	assert.equal(await run('waiting'), 'killed');
	await fixture.mine(142);
	assert.equal(await run(), 'immature');
	await fixture.mine(1);
	if (!(await broadcast('sweep'))) return;
	assert.equal(await run(), 'recovered');
	assert.deepEqual(await Promise.all([run(), run()]), [
		'recovered',
		'recovered'
	]);
	assert.deepEqual(observers, []);
}

// Leave the winner alive. Other processes see the saved intent while
// WalletKit's response or the miner's acknowledgement is held back.
async function probePendingReplies(
	file: string,
	session: Session,
	fixture: IFixture
): Promise<void> {
	const attempts: string[] = [];
	const observers: string[] = [];
	const stale = file + '.reviewed';
	const review = (path = file): ReturnType<typeof exitProcess> =>
		exitProcess(path, session, fixture, observers);
	const sends = ['close', 'sweep'];
	const pending: IFixture = {
		...fixture,
		signPsbt: async (packet) => {
			const reply = await fixture.signPsbt(packet);
			await assert.rejects(review(), /Unknown signing outcome/);
			await assert.rejects(review(stale), /Inconsistent wallet reservation/);
			return reply;
		},
		publish: async (hex) => {
			const role = sends.shift();
			assert(role);
			await assert.rejects(
				review(),
				new RegExp('Unknown ' + role + ' publication')
			);
			const reply = await fixture.publish(hex);
			assert.equal(await review(), role + '-mempool');
			await assert.rejects(review(stale), /Inconsistent wallet reservation/);
			return reply;
		}
	};
	assert.equal(
		await exitProcess(file, session, fixture, attempts, 'reviewed', true),
		'killed'
	);
	copyFileSync(file, stale);
	const resume = (): ReturnType<typeof exitProcess> =>
		exitProcess(file, session, pending, attempts);
	assert.equal(await resume(), 'close-mempool');
	await fixture.mine(144);
	assert.equal(await resume(), 'sweep-mempool');
	await fixture.mine(1);
	assert.equal(await review(), 'recovered');
	await assert.rejects(review(stale), /Inconsistent wallet reservation/);
	assert.deepEqual(attempts, ['signPsbt', 'signPsbt', 'publish', 'publish']);
	assert.deepEqual(observers, []);
}
