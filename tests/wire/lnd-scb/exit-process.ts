import assert from 'node:assert/strict';
import { isPrunedBlock } from '../../../src/direct-funding/lnd-history';
import type { Stage } from './exit-journal';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { join } from 'node:path';
import type { IJob } from './exit-owner';
import type { Session } from './session';
import type { Observed } from './exit-chain';

interface IOutage {
	scope: 'core' | 'lnd' | 'both';
	mempool: 'empty' | 'restore';
	stopOwner(): Promise<void>;
	probe(unavailable: 'core' | 'lnd' | 'backend'): Promise<void>;
}
export interface IFixture {
	outage(plan: IOutage): Promise<void>;
	includeMissing(kind: 'close' | 'sweep'): Promise<void>;
	walletFile: string;
	archive?: string;
	destination: string;
	signPsbt(packet: string): Promise<string>;
	publish(hex: string): Promise<string>;
	mine(count: number): Promise<void>;
	replace(height: number): Promise<void>;
	changeBranch?(): Promise<void>;
	history?: {
		prune(): Promise<void>;
		connect(backupFirst?: boolean): Promise<number>;
		disconnect(): Promise<void>;
		restart(): Promise<void>;
		pausePrimary?(): () => void;
	};
}

interface IMessage {
	method: string;
	params: unknown[];
	outcome?: Observed;
	failure?: string;
}
const reads = [
	'getbestblockhash',
	'getblockhash',
	'getblockheader',
	'getblock',
	'gettxspendingprevout',
	'getblockchaininfo',
	'gettxout',
	'getchaintips',
	'getrawtransaction',
	'getrawmempool',
	'testmempoolaccept'
];

export function exitProcess(
	file: string,
	{ lnd, core }: Session,
	fixture: IFixture,
	effects: string[],
	interrupt?: string,
	begin = false,
	control?:
		| { rescan: true }
		| { at: Stage; ready: () => Promise<void> }
		| { outage: (stopOwner: IOutage['stopOwner']) => Promise<void> }
): Promise<Observed | 'killed'> {
	const race = control && 'at' in control ? control : undefined;
	const outage = control && 'outage' in control ? control.outage : undefined;
	const job: IJob = {
		coordinated: !!outage,
		rescan: !!control && 'rescan' in control,
		file,
		walletFile: fixture.walletFile,
		raceAt: race?.at,
		lnd,
		destination: begin ? fixture.destination : undefined,
		archive: fixture.archive,
		begin,
		interrupt
	};
	return new Promise((resolve, reject) => {
		const child = fork(join(__dirname, 'exit-owner.ts'), [], {
			execArgv: ['--no-strip-types', '-r', 'ts-node/register/transpile-only'],
			serialization: 'advanced'
		});
		const timeout = setTimeout(() => {
			reject(new Error('Timed out waiting for recovery owner'));
			child.kill('SIGKILL');
		}, 90000);
		let answer: Observed | undefined;
		let failure: string | undefined;
		let paused = false;
		let cutting = false;
		child.on('error', reject);
		child.on('exit', (code, signal) => {
			clearTimeout(timeout);
			if (failure) return reject(new Error(failure));
			if (interrupt && signal === 'SIGKILL') {
				if (cutting) return; // The outage controller still has to restore the nodes.
				if (!outage) return resolve('killed');
			}
			if (!interrupt && code === 0 && answer) return resolve(answer);
			reject(
				new Error(
					'Unexpected recovery exit at ' +
						(interrupt ?? 'review') +
						' ' +
						(answer ?? signal ?? code)
				)
			);
		});
		child.on('message', async (message: IMessage) => {
			if (message.outcome || message.failure) {
				answer = message.outcome;
				failure = message.failure;
				return;
			}
			const { method, params } = message;
			try {
				let result: unknown;
				if (method === 'outage') {
					assert(outage && interrupt && !cutting);
					assert.deepEqual(params, [interrupt]);
					cutting = true;
					await outage(async () => {
						const exit = once(child, 'exit');
						assert(child.kill('SIGKILL'));
						assert.deepEqual(await exit, [null, 'SIGKILL']);
					});
					assert.equal(child.signalCode, 'SIGKILL');
					return resolve('killed');
				}
				if (method === 'contend') {
					assert(race && !paused);
					assert.deepEqual(params, [race.at]);
					paused = true;
					await race.ready();
				} else if (method === 'signPsbt' || method === 'publish') {
					effects.push(method);
					result = await fixture[method](String(params[0]));
				} else {
					if (!reads.includes(method))
						throw new Error('Unexpected recovery RPC: ' + method);
					result = await core.rpc(method, params);
				}
				child.send({ result });
			} catch (error) {
				if (job.rescan && method === 'getblock' && isPrunedBlock(error)) {
					child.send({ pruned: true });
					return;
				}
				reject(error);
				child.kill('SIGKILL');
			}
		});
		child.send(job);
	});
}
