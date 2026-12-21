/** Isolated crash tests. Only the controller can mine or change branches. */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { FileStorage } from '../../../src/storage';
import {
	ILndRegtestRecoveryStatus,
	resumeLndRegtestRecoveryScan
} from '../../../src/lnd';
import type { Session } from './session';
import { exitProcess, IFixture } from './exit-process';

export const resumable = [
	'fork-resume-provider',
	'fork-resume-peer',
	'fork-resume-payout'
] as const;

export async function exerciseRescan(
	mode: (typeof resumable)[number],
	file: string,
	session: Session,
	fixture: IFixture,
	effects: string[],
	unchanged: () => void,
	prior?: ILndRegtestRecoveryStatus
): Promise<void> {
	const provider = mode === 'fork-resume-provider';
	const peer = mode === 'fork-resume-peer';
	const { core, lnd } = session;
	const tip = await core.rpc<number>('getblockcount');
	const ancestor = tip - 307;
	const at = ancestor + (provider ? 5 : peer ? 6 : 4);
	const block = await core.rpc<string>('getblockhash', [at]);
	const { tx } = await core.rpc<{ tx: string[] }>('getblock', [block, 1]);
	assert.equal(tx.length, 2);
	assert(/^[0-9a-f]{64}$/.test(tx[1]));
	const path = file + '.scan';
	const run = (stop?: string): ReturnType<typeof exitProcess> =>
		exitProcess(file, session, fixture, effects, stop, false, { rescan: true });
	const progress = (): {
		cursor: { height: number };
		hits: { txid: string }[];
	} => {
		const rows: string[] = Object.values(
			JSON.parse(readFileSync(path, 'utf8'))
		);
		assert.equal(rows.length, 1);
		return JSON.parse(rows[0]).data;
	};
	const crash = async (when: 'before' | 'after'): Promise<void> => {
		const before = existsSync(path) ? readFileSync(path) : undefined;
		assert.equal(await run('scan-' + when), 'killed');
		const after = existsSync(path) ? readFileSync(path) : undefined;
		if (when === 'before') assert.deepEqual(after, before);
		else assert.notDeepEqual(after, before);
		unchanged();
	};
	const pending = async (
		phase: 'headers' | 'blocks',
		height: number,
		restarted = false
	): Promise<void> => {
		const message = [
			'Scan pending',
			phase,
			height,
			restarted ? 'restarted' : 'saved'
		].join(' ');
		await assert.rejects(run(), { message });
		assert.equal(progress().cursor.height, height);
		unchanged();
	};
	assert(!existsSync(path));
	await assert.rejects(
		exitProcess(file, session, fixture, effects),
		/Incomplete recovery history/
	);
	unchanged();
	await crash('before');
	await crash('after');
	if (provider) {
		assert(prior && prior.height === tip - 1);
		assert.equal(progress().cursor.height, prior.height - 96);
		// The scanned tip remains an ancestor. Continue from the old cursor.
		await fixture.mine(1);
		await pending('headers', prior.height - 192);
		await pending('headers', prior.height - 288);
		await pending('blocks', ancestor + 78);
		assert.equal(progress().hits[0].txid, tx[1]);
		await crash('after');
		assert.equal(progress().cursor.height, ancestor + 174);
		await pending('blocks', ancestor + 270);
		const message = 'Competing provider input at ' + at + ' depth 304 ' + tx[1];
		await assert.rejects(run(), { message });
		unchanged();
		// Independently use the public monitor with a new store handle each time.
		for (let batch = 1; batch <= 7; batch++) {
			const result = await resumeLndRegtestRecoveryScan(
				core,
				lnd,
				new FileStorage(file),
				prior.requestId,
				new FileStorage(file + '.monitor'),
				prior
			);
			if (batch < 7) {
				assert.equal(result.state, 'scanning');
				assert(!('spends' in result));
			} else {
				assert.equal(result.state, 'reorged');
				assert.deepEqual(result.spends, [
					{ target: 'provider', txid: tx[1], confirmations: 304 }
				]);
			}
			unchanged();
		}
	} else {
		// The journal pins the inclusion itself. Its parent is the common block.
		assert.equal(progress().cursor.height, ancestor + 95);
		assert.equal(progress().hits[0].txid, tx[1]);
		if (peer) {
			assert(fixture.changeBranch);
			await fixture.changeBranch();
			await pending('blocks', ancestor + 95, true);
			assert.equal(progress().hits.length, 1);
			assert.notEqual(progress().hits[0].txid, tx[1]);
		}
		await pending('blocks', ancestor + 191);
		await pending('blocks', ancestor + 287);
		await crash('before');
		await crash('after');
		const reason = peer ? /Displaced close block/ : /Displaced payout block/;
		await assert.rejects(run(), reason);
		unchanged();
	}
	const finalTip = await core.rpc<number>('getblockcount');
	assert.equal(progress().cursor.height, finalTip);
	console.log({
		mode,
		ancestor,
		verifiedBlocks: finalTip - ancestor,
		oldHitDiscarded: peer,
		monitorBatches: provider ? 7 : 0
	});
}
