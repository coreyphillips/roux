/** Only the test controller may reconnect a history source or request blocks. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { FileStorage } from '../../../src/storage';
import { BitcoinCoreRpcError } from '../../../src/swaps/bitcoin-core-chain';
import { exerciseSharedDelivery } from './exit-history-shared';
import { isPrunedBlock } from '../../../src/direct-funding/lnd-history';
import {
	ILndRegtestRecoveryStatus,
	ILndRegtestScanPending,
	requestLndRegtestScanBlock,
	resumeLndRegtestRecoveryScan
} from '../../../src/lnd';
import type { Session } from './session';
import { exitProcess, IFixture } from './exit-process';
import { interruptDelivery, lateBeforeSwitch } from './exit-history-stall';
import {
	connectedPair,
	checkDisconnected,
	interruptTransfer
} from './exit-history-switch';

export const prunedCases = [
	'fork-prune-provider',
	'fork-prune-payout',
	'fork-prune-switch-provider',
	'fork-prune-switch-payout',
	'fork-prune-stall-provider',
	'fork-prune-stall-payout',
	'fork-prune-shared-provider',
	'fork-prune-shared-payout',
	'fork-prune-shared-restore-provider',
	'fork-prune-shared-restore-payout'
] as const;

// The paired fixture uses bitcoin-cli. Reproduce the SDK's JSON-RPC error
// only for the exact Core response, without passing CLI arguments over IPC.
function client(core: Session['core']): Session['core'] {
	return {
		async rpc<T>(method: string, params?: unknown[]): Promise<T> {
			try {
				return await core.rpc<T>(method, params);
			} catch (error) {
				const { stderr } = error as { stderr?: string };
				if (
					method === 'getblock' &&
					stderr?.trim() ===
						'error code: -1\nerror message:\nBlock not available (pruned data)'
				)
					throw new BitcoinCoreRpcError(
						method,
						-1,
						'Block not available (pruned data)'
					);
				throw error;
			}
		}
	};
}

export async function exercisePrunedScan(
	mode: (typeof prunedCases)[number],
	file: string,
	session: Session,
	fixture: IFixture,
	effects: string[],
	unchanged: () => void,
	prior?: ILndRegtestRecoveryStatus
): Promise<void> {
	const source = fixture.history;
	assert(source);
	const core = client(session.core);
	const provider = mode.endsWith('-provider');
	const switching = mode.startsWith('fork-prune-switch-');
	const shared = mode.startsWith('fork-prune-shared-');
	const stalling = mode.startsWith('fork-prune-stall-');
	assert.equal(!!prior, provider);
	const first = (await core.rpc<number>('getblockcount')) - 306;
	let at = first + (provider ? (switching ? 280 : 4) : 3);
	const hashAt = (h: number): Promise<string> => core.rpc('getblockhash', [h]);
	let { tx } = await core.rpc<{ tx: string[] }>('getblock', [
		await hashAt(at),
		1
	]);
	assert.equal(tx.length, 2);
	const path = file + '.scan';
	const current = (): {
		cursor: { height: number };
		hits: { txid: string }[];
	} => {
		const values: string[] = Object.values(
			JSON.parse(readFileSync(path, 'utf8'))
		);
		assert.equal(values.length, 1);
		return JSON.parse(values[0]).data;
	};
	const run = (stop?: string, reader = core): ReturnType<typeof exitProcess> =>
		exitProcess(
			file,
			{ ...session, core: reader },
			fixture,
			effects,
			stop,
			false,
			{
				rescan: true
			}
		);
	const review = async (): Promise<
		ILndRegtestRecoveryStatus | ILndRegtestScanPending
	> => {
		assert(prior);
		const result = await resumeLndRegtestRecoveryScan(
			core,
			session.lnd,
			new FileStorage(file),
			prior.requestId,
			new FileStorage(file + '.monitor'),
			prior
		);
		if (result.state === 'scanning') assert(!('spends' in result));
		unchanged();
		return result;
	};
	if (prior) {
		for (let batch = 1; batch <= 3; batch++) {
			await assert.rejects(run(), /Scan pending headers/);
			const status = await review();
			assert(status.state === 'scanning' && status.phase === 'headers');
			assert.equal(status.cursorHeight, prior.height - batch * 96);
		}
	}
	await source.prune();
	const info = await core.rpc<{
		pruned: boolean;
		blocks: number;
		bestblockhash: string;
		pruneheight: number;
	}>('getblockchaininfo');
	assert(info.pruned && info.pruneheight > first + 8);
	let tip = info.blocks;
	let activeTip = info.bestblockhash;
	assert.equal(tip, first + 606);
	await assert.rejects(
		exitProcess(file, session, fixture, effects),
		/Pruned recovery requires a read-only scan/
	);
	unchanged();
	const missing = async (height: number): Promise<ILndRegtestScanPending> => {
		const block = { height, hash: await hashAt(height) };
		await assert.rejects(run(), {
			message: 'Missing block ' + height + ' ' + block.hash
		});
		assert.equal(current().cursor.height, height - 1);
		unchanged();
		if (prior) {
			const pending = await review();
			assert(pending.state === 'scanning' && pending.phase === 'blocks');
			assert.equal(pending.cursorHeight, height - 1);
			assert.deepEqual(pending.missingBlock, block);
			return pending;
		}
		return {
			state: 'scanning',
			phase: 'blocks',
			cursorHeight: height - 1,
			height: tip,
			tip: activeTip,
			restarted: false,
			missingBlock: block
		};
	};
	const available = async (hash: string): Promise<boolean> => {
		try {
			const block = await core.rpc<{ hash: string }>('getblock', [hash, 1]);
			assert.equal(block.hash, hash);
			return true;
		} catch (error) {
			if (!isPrunedBlock(error)) throw error;
			return false;
		}
	};
	const wait = async (hash: string): Promise<void> => {
		for (let i = 0; i < 100; i++) {
			if (await available(hash)) return;
			await sleep(50);
		}
		assert.fail('History source did not deliver a requested block');
	};
	const gap = await missing(first);
	const initial = readFileSync(path);
	let peer = await source.connect();
	const fetch = async (h: number, id = peer): Promise<void> => {
		const hash = await hashAt(h);
		if (await available(hash)) return;
		await core.rpc('getblockfrompeer', [hash, id]);
		await wait(hash);
	};
	// Later blocks cannot bridge the gap. Check both independent sources.
	if (switching) {
		const ids = await connectedPair(core, gap);
		await fetch(first + 3, ids[0]);
		await fetch(first + 4, ids[1]);
	} else await fetch(at);
	if (!shared) {
		await source.disconnect();
		await assert.rejects(
			requestLndRegtestScanBlock(core, gap, peer),
			/Peer does not exist/
		);
	}
	await missing(first);
	assert.deepEqual(readFileSync(path), initial);
	if (!shared) peer = await source.connect();
	if (stalling) {
		assert(source.pausePrimary);
		await lateBeforeSwitch(core, gap, peer, source.pausePrimary, wait);
		assert.deepEqual(readFileSync(path), initial);
	} else {
		assert.equal(
			await requestLndRegtestScanBlock(core, gap, peer),
			'requested'
		);
		await wait(await hashAt(first));
	}
	assert.equal(await requestLndRegtestScanBlock(core, gap, peer), 'available');
	for (let h = first + 1; h < first + 7; h++) await fetch(h);
	assert.equal(await run('scan-before'), 'killed');
	assert.deepEqual(readFileSync(path), initial);
	assert.equal(await run('scan-after'), 'killed');
	if (switching && provider) assert.deepEqual(current().hits, []);
	else assert.equal(current().hits[0].txid, tx[1]);
	const next = await missing(first + 7);
	const partial = readFileSync(path);
	let resume: number;
	let interrupted: ILndRegtestScanPending;
	if (shared) {
		await exerciseSharedDelivery(
			core,
			next,
			peer,
			source,
			file + '.transfers',
			provider,
			mode.startsWith('fork-prune-shared-restore-'),
			async () => {
				await missing(first + 7);
				assert.deepEqual(readFileSync(path), partial);
			},
			wait
		);
		assert.deepEqual(readFileSync(path), partial);
		unchanged();
		await source.disconnect();
		resume = first + 8;
		interrupted = await missing(resume);
	} else if (stalling) {
		assert(source.pausePrimary);
		await interruptDelivery(
			core,
			next,
			peer,
			source.pausePrimary,
			!provider,
			async () => {
				await missing(first + 7);
				assert.deepEqual(readFileSync(path), partial);
			}
		);
		assert.deepEqual(readFileSync(path), partial);
		unchanged();
		await source.disconnect();
		resume = first + 8;
		interrupted = await missing(resume);
	} else if (switching) {
		const ids = await interruptTransfer(
			core,
			fixture,
			next,
			wait,
			provider
				? undefined
				: (reader): ReturnType<typeof run> => run(undefined, reader)
		);
		assert.deepEqual(readFileSync(path), partial);
		unchanged();
		tip = await core.rpc('getblockcount');
		assert.equal(tip, first + 607);
		activeTip = await hashAt(tip);
		assert.notEqual(activeTip, info.bestblockhash);
		if (prior) {
			const old = tx[1];
			at += 3;
			({ tx } = await core.rpc<{ tx: string[] }>('getblock', [
				await hashAt(at),
				1
			]));
			assert.equal(tx.length, 2);
			assert.notEqual(tx[1], old);
			await assert.rejects(run(), /Scan pending headers .* restarted/);
			for (let i = 0; i < 3; i++) {
				if (i) await assert.rejects(run(), /Scan pending headers .* saved/);
				const status = await review();
				assert(status.state === 'scanning' && status.phase === 'headers');
				assert.equal(status.restarted, i === 0);
			}
		}
		resume = first + 8;
		interrupted = await missing(resume);
		const offline = readFileSync(path);
		await checkDisconnected(core, interrupted, ids);
		await missing(resume);
		assert.deepEqual(readFileSync(path), offline);
		console.log({ mode, sources: ids.length, connected: 0, resume, tip });
	} else {
		assert.equal(
			await requestLndRegtestScanBlock(core, next, peer),
			'requested'
		);
		await wait(await hashAt(first + 7));
		await source.disconnect();
		await source.restart();
		assert.deepEqual(readFileSync(path), partial);
		unchanged();
		const survived = await available(await hashAt(first + 7));
		if (!provider) assert(survived, 'Expected flushed block after restart');
		resume = first + (survived ? 8 : 7);
		interrupted = await missing(resume);
		assert.equal(current().hits[0].txid, tx[1]);
		console.log({
			mode,
			first,
			at,
			tip,
			pruneHeight: info.pruneheight,
			survived,
			resume
		});
	}
	peer = await source.connect();
	if (switching) assert.equal(await core.rpc('getconnectioncount'), 1);
	assert.equal(
		await requestLndRegtestScanBlock(core, interrupted, peer),
		'requested'
	);
	await wait(await hashAt(resume));
	// Restore the remaining gap. The scan still checks every block.
	for (let h = resume + 1; h <= tip; h++) {
		if (await available(await hashAt(h))) break;
		await fetch(h);
	}
	await source.disconnect();
	for (let h = resume - 1 + 96; h < tip; h += 96) {
		await assert.rejects(run(), {
			message: 'Scan pending blocks ' + h + ' saved'
		});
		assert.equal(current().cursor.height, h);
		unchanged();
	}
	if (prior) {
		const depth = tip - at + 1;
		await assert.rejects(run(), {
			message:
				'Competing provider input at ' + at + ' depth ' + depth + ' ' + tx[1]
		});
		let result = await review();
		for (let i = 0; i < 7 && result.state === 'scanning'; i++) {
			assert(!result.missingBlock);
			result = await review();
		}
		assert.equal(result.state, 'reorged');
		assert.deepEqual(result.spends, [
			{ target: 'provider', txid: tx[1], confirmations: depth }
		]);
	} else await assert.rejects(run(), /Displaced payout block/);
	assert.equal(current().cursor.height, tip);
	unchanged();
	console.log({
		mode,
		blocks: tip - first + 1,
		confirmed: tip - at + 1,
		unchanged: true
	});
}
