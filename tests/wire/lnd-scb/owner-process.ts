import { fork } from 'node:child_process';
import { join } from 'node:path';
import type {
	getLndRegtestFundingStatus,
	ILndRegtestRecoveryStatus,
	listLndRegtestFundingAttempts
} from '../../../src/lnd';
import type { Session } from './session';

interface ISummary {
	attempt: ReturnType<typeof listLndRegtestFundingAttempts>[number];
	funding: Awaited<ReturnType<typeof getLndRegtestFundingStatus>>;
	status: ILndRegtestRecoveryStatus;
	checkpoint: ILndRegtestRecoveryStatus | null;
}
export interface IRacer {
	atWallet: boolean;
	outcome?: 'submitted' | 'blocked' | 'killed';
	ready: () => Promise<void>;
}

interface IMessage {
	outcome?: IRacer['outcome'];
	method: string;
	params: unknown[];
	summary?: ISummary;
}

export function owner(
	file: string,
	session: Session,
	writes: string[],
	stop: string,
	requestId?: string,
	racer?: IRacer
): Promise<ISummary | undefined> {
	const { core, ...opening } = session;
	return new Promise((resolve, reject) => {
		const child = fork(join(__dirname, 'crash-owner.ts'), [], {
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
			if (racer) {
				if (signal === 'SIGKILL' && stop !== 'complete')
					racer.outcome = 'killed';
				else if (code !== 0 || !racer.outcome)
					return reject(new Error('Unexpected race exit ' + (signal ?? code)));
				return resolve(undefined);
			}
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
			async ({ method, params, summary: result, outcome }: IMessage) => {
				if (outcome && racer) {
					racer.outcome = outcome;
					return;
				}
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
						writes.push(
							method === lock && params[2] === true ? persist : method
						);
					if (racer?.atWallet && method === lock && params[2] === false)
						await racer.ready();
					const reply = await core.rpc(method, params);
					// Hold each process at its last tip check before reservation.
					if (
						racer &&
						!racer.atWallet &&
						method === 'getbestblockhash' &&
						writes.length === 0
					)
						await racer.ready();
					child.send({ result: reply });
				} catch (error) {
					if (
						racer &&
						method === lock &&
						params[2] === false &&
						/output already locked/.test(error.message)
					) {
						child.send({ failed: true });
						return;
					}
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
			racing: !!racer,
			requestId
		});
	});
}

export const lock = 'lockunspent';
export const persist = 'persist-lock';
