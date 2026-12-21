/** Contend for one pruned block from separate OS processes. */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { cpSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Core } from '../../../src/direct-funding/lnd-chain';
import { isPrunedBlock } from '../../../src/direct-funding/lnd-history';
import {
	ILndRegtestScanPending,
	initializeLndRegtestHistory,
	recoverLndRegtestHistory,
	reviewLndRegtestBlockTransfer,
	requestSharedLndRegtestBlock
} from '../../../src/lnd';
import type { IFixture } from './exit-process';
import type { IHistoryJob } from './history-owner';

interface IMessage {
	method: string;
	params: unknown[];
	id: number;
	outcome?: string;
	failure?: string;
}

// Hold the winning worker at dispatch until its competitor exits. Only
// the controller can forward the single approved hash to the chosen ID.
async function race(
	core: Core,
	jobs: IHistoryJob[],
	submit: boolean,
	whileHeld: () => Promise<void>
): Promise<number> {
	const children = jobs.map(() =>
		fork(join(__dirname, 'history-owner.ts'), [], {
			execArgv: ['--no-strip-types', '-r', 'ts-node/register/transpile-only']
		})
	);
	let winner = -1;
	let busy = -1;
	let dispatches = 0;
	let submitted = 0;
	const exits = children.map(
		(child) =>
			new Promise<void>((resolve) => child.once('exit', () => resolve()))
	);
	let start!: () => void;
	const ready = new Promise<void>((resolve) => {
		start = resolve;
	});
	let waiting = 0;
	let held = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await new Promise<void>((resolve, reject) => {
			timer = setTimeout(
				() => reject(new Error('Request race timed out')),
				30000
			);
			const complete = (): void => {
				if (held && busy >= 0) resolve();
			};
			children.forEach((child, index) => {
				const { gap, source } = jobs[index];
				child.on('error', reject);
				child.on(
					'message',
					async ({ id, method, params, outcome, failure }: IMessage) => {
						try {
							if (failure) throw new Error(failure);
							if (outcome) {
								assert.equal(outcome, 'busy');
								assert.equal(busy, -1);
								busy = index;
								complete();
								return;
							}
							if (id === 1) {
								if (++waiting === 2) start();
								await ready;
							}
							if (method === 'getblockfrompeer') {
								assert.equal(++dispatches, 1);
								assert.deepEqual(params, [
									gap.missingBlock?.hash,
									source.peerId
								]);
								winner = index;
								if (submit) {
									await core.rpc(method, params);
									submitted++;
								}
								held = true;
								complete();
								return;
							}
							if (index === winner) return;
							assert(
								[
									'getblockchaininfo',
									'getbestblockhash',
									'getblockhash',
									'getblock',
									'getpeerinfo'
								].includes(method)
							);
							try {
								const result = await core.rpc(method, params);
								child.send({ id, result });
							} catch (error) {
								if (!isPrunedBlock(error)) throw error;
								child.send({ id, pruned: true });
							}
						} catch (error) {
							reject(error);
						}
					}
				);
				child.send(jobs[index]);
			});
		});
		assert.notEqual(winner, busy);
		assert.equal(dispatches, 1);
		assert.equal(submitted, submit ? 1 : 0);
		await whileHeld();
		assert(children[winner].kill('SIGKILL'));
		await Promise.all(exits);
		assert.equal(children[winner].signalCode, 'SIGKILL');
		assert.equal(children[busy].exitCode, 0);
		console.log({ contenders: 2, busy: 1, dispatches, submitted });
		return winner;
	} finally {
		clearTimeout(timer);
		for (const child of children)
			if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
		await Promise.all(exits);
	}
}

export async function exerciseSharedDelivery(
	core: Core,
	gap: ILndRegtestScanPending,
	primary: number,
	history: NonNullable<IFixture['history']>,
	directory: string,
	submit: boolean,
	restore: boolean,
	unchanged: () => Promise<void>,
	wait: (hash: string) => Promise<void>
): Promise<void> {
	assert(gap.missingBlock && history.pausePrimary);
	const { hash, height } = gap.missingBlock;
	const review = (): ReturnType<typeof reviewLndRegtestBlockTransfer> =>
		reviewLndRegtestBlockTransfer(core, gap, directory);
	initializeLndRegtestHistory(directory);
	const file = join(directory, 'requests.json');
	const initial = readFileSync(file);
	const before = await review();
	assert(before.state === 'missing' && !before.inFlight);
	assert.equal(before.previousAttempt, null);
	assert.equal(before.sources.length, 2);
	const first = before.sources.find((p) => p.peerId === primary);
	let other = before.sources.find((p) => p.peerId !== primary);
	assert(first && other);
	const jobs = [first, submit ? first : other].map((source) => ({
		gap,
		directory,
		source
	}));
	const calls: unknown[][] = [];
	const client = {
		async rpc<T>(method: string, params?: unknown[]): Promise<T> {
			if (method === 'getblockfrompeer') calls.push(params ?? []);
			return core.rpc<T>(method, params);
		},
		// The controller restarts Core only between these operations.
		withRpcConnection<T>(run: (sender: Core) => Promise<T>): Promise<T> {
			return run(this);
		}
	};
	const resume = submit ? history.pausePrimary() : undefined;
	let chosen: typeof first;
	let revision: string;
	let consumed: string | null = null;
	const blocked = async (): Promise<void> => {
		await assert.rejects(review(), /history directory/i);
		await assert.rejects(
			requestSharedLndRegtestBlock(client, gap, directory, first, null, 5000),
			/history directory/i
		);
		assert.deepEqual(calls, []);
		await unchanged();
	};
	const interrupt = async (): Promise<void> => {
		if (!restore) return;
		const live = await review();
		assert(live.state === 'missing' && live.previousAttempt);
		consumed = live.previousAttempt;
		if (submit) {
			renameSync(directory, directory + '.lost');
		} else {
			cpSync(directory, directory + '.latest', { recursive: true });
			writeFileSync(file, initial);
		}
		assert.equal(recoverLndRegtestHistory(directory), 'busy');
		await assert.rejects(review(), /history directory/i);
		assert.equal(
			await requestSharedLndRegtestBlock(
				client,
				gap,
				directory,
				first,
				null,
				5000
			),
			'busy'
		);
	};
	try {
		chosen = jobs[await race(core, jobs, submit, interrupt)].source;
		if (restore) {
			await blocked();
			if (!submit) {
				// Even a byte-identical replacement has a different directory identity.
				renameSync(directory, directory + '.rollback');
				cpSync(directory + '.latest', directory, { recursive: true });
				await blocked();
				assert.throws(() => recoverLndRegtestHistory(directory), /Set aside/);
				renameSync(directory, directory + '.copy');
			}
			assert.throws(() => initializeLndRegtestHistory(directory));
			assert.equal(recoverLndRegtestHistory(directory), 'recovered');
			assert.equal(
				await requestSharedLndRegtestBlock(
					client,
					gap,
					directory,
					chosen,
					consumed,
					5000
				),
				'review-required'
			);
			console.log({
				directory: submit ? 'missing' : 'rollback and replacement',
				repairWhileBusy: false,
				staleRequests: calls.length
			});
		}
		await unchanged();
		const saved = await review();
		assert(saved.state === 'missing' && saved.previousAttempt);
		assert.equal(saved.inFlight, submit);
		revision = saved.previousAttempt;
		if (restore) {
			assert.equal(revision, consumed);
			const currentChoice = saved.sources.find(
				(p) => p.peerId === chosen.peerId
			);
			assert(
				currentChoice &&
					currentChoice.epoch !== chosen.epoch &&
					currentChoice.sessionId === chosen.sessionId
			);
			chosen = currentChoice;
			other = saved.sources.find((p) => p.peerId !== primary);
			assert(other);
		}
		assert.equal(
			await requestSharedLndRegtestBlock(
				client,
				gap,
				directory,
				other,
				null,
				5000
			),
			'review-required'
		);
		if (submit) {
			assert.equal(
				await requestSharedLndRegtestBlock(
					client,
					gap,
					directory,
					other,
					revision,
					5000
				),
				'in-flight'
			);
			await unchanged();
		}
		assert.deepEqual(calls, []);
	} finally {
		resume?.();
	}
	if (submit) {
		await wait(hash);
		assert.equal(
			await requestSharedLndRegtestBlock(
				client,
				gap,
				directory,
				other,
				revision,
				5000
			),
			'available'
		);
		assert.deepEqual(calls, []);
		console.log({ height, deliveredAfterKill: true, repeated: 0 });
		return;
	}
	await history.disconnect();
	await history.restart();
	assert.equal(await history.connect(true), primary);
	await unchanged();
	const current = await review();
	assert(current.state === 'missing' && !current.inFlight);
	assert.equal(current.previousAttempt, revision);
	const replacement = current.sources.find((s) => s.peerId === chosen.peerId);
	assert(replacement && replacement.sessionId !== chosen.sessionId);
	assert.equal(
		await requestSharedLndRegtestBlock(
			client,
			gap,
			directory,
			chosen,
			revision,
			5000
		),
		'review-required'
	);
	assert.deepEqual(calls, []);
	assert.equal(
		await requestSharedLndRegtestBlock(
			client,
			gap,
			directory,
			replacement,
			revision,
			5000
		),
		'available'
	);
	assert.deepEqual(calls, [[hash, replacement.peerId]]);
	console.log({
		height,
		reusedId: chosen.peerId,
		staleRequests: 0,
		approved: 1
	});
}
