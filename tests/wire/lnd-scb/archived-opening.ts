/** Private to the isolated miner and its original, intact bbolt receiver.
 * Neither an RPC cancellation nor an owner-supplied status proves non-use.
 * The stopped receiver is the sole source of the historical commitments. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
	getLndRegtestRecoveryStatus,
	ILndBackupFields,
	ILndRegtestFunding,
	listLndRegtestFundingAttempts,
	loadLndRegtestCheckpoint
} from '../../../src/lnd';
import { loadAttempt } from '../../../src/direct-funding/lnd-journal';
import { openingEndpoint } from '../../../src/direct-funding/lnd-opening';
import { requestJson } from '../../../src/link/http';
import { FileStorage } from '../../../src/storage';

interface IArchive {
	start: number;
	confirmation: number;
	depth: number;
	balance: number;
	fields: ILndBackupFields;
}

type Session = Pick<ILndRegtestFunding, 'core' | 'lnd' | 'terms'>;

export async function checkCancellation({
	lnd,
	terms
}: Session): Promise<void> {
	const ep = openingEndpoint(lnd);
	const read = <T>(path: string): Promise<T> =>
		requestJson(ep, 'GET', '/v1/channels' + path);
	const pending = await read<{
		pending_open_channels: unknown[];
		pending_force_closing_channels: unknown[];
		waiting_close_channels: unknown[];
	}>('/pending');
	assert.deepEqual(pending.pending_open_channels, []);
	assert.deepEqual(pending.pending_force_closing_channels, []);
	assert.deepEqual(pending.waiting_close_channels, []);
	assert.deepEqual((await read<{ channels: unknown[] }>('')).channels, []);
	const { channels } = await read<{ channels: Record<string, string>[] }>(
		'/closed'
	);
	assert.equal(channels.length, 1);
	const row = channels[0];
	assert.equal(row.channel_point, terms.point);
	assert.equal(row.remote_pubkey, terms.provider);
	assert.equal(row.capacity, String(terms.capacitySat));
	assert.equal(row.settled_balance, String(terms.localBalanceSat));
	assert.equal(row.chan_id, '0');
	assert.equal(row.close_type, 'FUNDING_CANCELED');
}

// This predicate can only refuse a proposed exit. The signer separately
// requires the local reader, an authenticated backup and live observations.
export function checkInclusion(
	confirmation: number,
	required: number,
	status: {
		height: number;
		confirmations: number;
		expiryHeight: number;
	}
): number {
	const first = status.height - status.confirmations + 1;
	assert(Number.isSafeInteger(required) && required >= 1 && required <= 6);
	assert(
		Number.isSafeInteger(status.confirmations) &&
			status.confirmations >= Math.max(6, required),
		'Insufficient recovery depth'
	);
	assert(
		Number.isSafeInteger(first) &&
			Number.isSafeInteger(status.expiryHeight) &&
			status.expiryHeight > 0 &&
			first >= status.expiryHeight,
		'Funding predates deadline'
	);
	assert(
		confirmation === 0 || confirmation === first,
		'Inconsistent archived height'
	);
	return first;
}

// Remove the private scratch directory even if the Go reader times out.
function readHistory(fd: number, point: string): IArchive {
	const dir = mkdtempSync(join(tmpdir(), 'roux-history-reader-'));
	try {
		const reader = spawnSync('read-regtest-history', [point], {
			env: { PATH: process.env.PATH, TMPDIR: dir },
			stdio: [fd, 'pipe', 'pipe'],
			encoding: 'utf8',
			timeout: 15000,
			maxBuffer: 65536
		});
		if (reader.error) throw reader.error;
		if (reader.status !== 0)
			throw new Error('No verified pending channel history');
		return JSON.parse(reader.stdout);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export function inspectArchive(
	fd: number,
	storage: FileStorage,
	{ core, lnd }: Pick<Session, 'core' | 'lnd'>
): { session: Session; verify(fields?: ILndBackupFields): Promise<void> } {
	assert.equal(process.env.ROUX_LND_DELAY_REGTEST, '1');
	const attempts = listLndRegtestFundingAttempts(storage);
	assert.equal(attempts.length, 1);
	const { requestId, txid } = attempts[0];
	const saved = loadAttempt(storage, requestId);
	const { terms, hex, recovery } = saved;
	assert(hex && recovery);
	const archive = readHistory(fd, terms.point);
	assert(Number.isSafeInteger(archive.start) && archive.start > 0);
	assert.equal(archive.start + 2016, recovery.expiryHeight);
	assert.equal(archive.depth, recovery.requiredConfs);
	assert.equal(archive.balance, terms.localBalanceSat);
	assert.equal(archive.fields.point, terms.point);
	const session = { core, lnd, terms };
	const unchanged = (): void => {
		assert.equal(
			loadLndRegtestCheckpoint(storage, requestId),
			null,
			'Retained checkpoint'
		);
		assert.deepEqual(listLndRegtestFundingAttempts(storage), attempts);
		assert(
			isDeepStrictEqual(loadAttempt(storage, requestId), saved),
			'Changed funding attempt'
		);
	};
	let pinnedTip: string | undefined;
	const verify = async (fields?: ILndBackupFields): Promise<void> => {
		unchanged();
		if (fields)
			assert(
				isDeepStrictEqual(archive.fields, fields),
				'Opening commitment differs from archive'
			);
		const status = await getLndRegtestRecoveryStatus(
			core,
			lnd,
			storage,
			requestId
		);
		assert.equal(status.state, 'unresolved');
		assert.deepEqual(status.spends, []);
		const { height, tip } = status;
		pinnedTip ??= tip;
		assert.equal(tip, pinnedTip, 'Changed recovery tip');
		const first = checkInclusion(archive.confirmation, archive.depth, status);
		const info = await core.rpc<{ pruned: boolean; blocks: number }>(
			'getblockchaininfo'
		);
		assert.equal(info.pruned, false);
		assert.equal(info.blocks, height);
		const tips =
			await core.rpc<{ hash: string; status: string; height: number }[]>(
				'getchaintips'
			);
		assert.equal(tips.length, 1, 'Competing chain history');
		assert.equal(tips[0].status, 'active');
		assert.equal(tips[0].hash, tip);
		assert.equal(tips[0].height, height);
		const block = await core.rpc<string>('getblockhash', [first]);
		assert(
			(await core.rpc('getrawtransaction', [txid, false, block])) === hex,
			'Different funding transaction'
		);
		await checkCancellation(session);
		assert.equal(
			await core.rpc('getbestblockhash'),
			tip,
			'Changed recovery tip'
		);
		unchanged();
	};
	return { session, verify };
}
