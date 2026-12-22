/** Disposable owner process. IPC connects only to the parent regtest fixture. */
import assert from 'node:assert/strict';
import { FileStorage, IWalletChange } from '../../../src/storage';
import {
	captureLndRegtestCheckpoint,
	fundLndRegtestChannel,
	getLndRegtestFundingStatus,
	getLndRegtestRecoveryStatus,
	listLndRegtestFundingAttempts,
	loadLndRegtestCheckpoint
} from '../../../src/lnd';
import { openingOptions, Session } from './session';

type Job = {
	file: string;
	stop: string;
	lnd: Session['lnd'];
	opening?: Omit<Session, 'core'>;
	requestId?: string;
	racing?: boolean;
};

async function run(job: Job): Promise<void> {
	assert(
		process.env.ROUX_LND_CRASH_REGTEST === '1' ||
			process.env.ROUX_LND_DELAY_REGTEST === '1'
	);
	const stop = (stage: string): void => {
		if (job.stop === stage) process.kill(process.pid, 'SIGKILL');
	};
	class Ledger extends FileStorage {
		commitWalletData(changes: readonly IWalletChange[]): void {
			const checkpoint = changes.some((row) => row.key.endsWith(':checkpoint'));
			if (checkpoint) stop('before-checkpoint');
			super.commitWalletData(changes);
			if (checkpoint) stop('after-checkpoint');
			else stop('saved-' + listLndRegtestFundingAttempts(this)[0].lastStep);
		}
	}
	const storage = new Ledger(job.file);
	const core = {
		async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
			stop('before-' + method);
			const result = await new Promise<T>((resolve, reject) => {
				process.once('message', (reply: { failed?: boolean; result: T }) => {
					if (reply.failed) reject(new Error('Regtest RPC failed: ' + method));
					else resolve(reply.result);
				});
				process.send!({ method, params });
			});
			stop(
				'after-' +
					(method === 'lockunspent' && params[2] === true
						? 'persist-lock'
						: method)
			);
			return result;
		}
	};
	if (job.opening && job.requestId) {
		try {
			const txid = await fundLndRegtestChannel(
				openingOptions({ ...job.opening, core }, job.requestId),
				storage
			);
			assert.equal(
				job.stop,
				'complete',
				'Expected owner interruption during funding'
			);
			assert.equal(txid + ':0', job.opening.point);
			process.send!({ outcome: 'submitted' }, () => process.disconnect());
		} catch (err) {
			if (
				!job.racing ||
				!/already attempted|Regtest RPC failed: lockunspent/.test(err.message)
			)
				throw err;
			process.send!({ outcome: 'blocked' }, () => process.disconnect());
		}
		return;
	}
	// Recovery starts with the ledger and local connections only.
	const attempts = listLndRegtestFundingAttempts(storage);
	assert.equal(attempts.length, 1);
	const { requestId } = attempts[0];
	if (job.stop.endsWith('-checkpoint')) {
		await captureLndRegtestCheckpoint(core, job.lnd, storage, requestId);
		throw new Error('Expected owner interruption during checkpoint commit');
	}
	const funding = await getLndRegtestFundingStatus(core, storage, requestId);
	const status = await getLndRegtestRecoveryStatus(
		core,
		job.lnd,
		storage,
		requestId
	);
	if (job.stop === 'before-cancellation') {
		assert.equal(status.state, 'expiry-near');
		assert.equal(status.expiryHeight - status.height, 1);
		stop(job.stop);
	}
	assert.equal(job.stop, 'restart');
	process.send!(
		{
			summary: {
				attempt: attempts[0],
				funding,
				status,
				checkpoint: loadLndRegtestCheckpoint(storage, requestId)
			}
		},
		() => process.disconnect()
	);
}

if (require.main === module && process.send) {
	process.once('message', (job: Job) => {
		run(job).catch((error: Error) => {
			console.error(error.message);
			process.exit(1);
		});
	});
}
