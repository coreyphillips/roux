/** One local requester. No wallet credentials or peer controls cross IPC. */
import type { Core } from '../../../src/direct-funding/lnd-chain';
import { BitcoinCoreRpcError } from '../../../src/swaps/bitcoin-core-chain';
import {
	ILndRegtestHistorySource,
	ILndRegtestScanPending,
	requestSharedLndRegtestBlock
} from '../../../src/lnd';

export interface IHistoryJob {
	gap: ILndRegtestScanPending;
	directory: string;
	source: ILndRegtestHistorySource;
}

if (require.main === module && process.send) {
	process.once('message', (job: IHistoryJob) => {
		let next = 0;
		// The controller keeps the same disposable Core running until both
		// children exit. The connection is the child's private IPC channel.
		const rpc = <T>(method: string, params: unknown[] = []): Promise<T> =>
			new Promise((resolve, reject) => {
				const id = ++next;
				const receive = (reply: {
					id: number;
					result: T;
					pruned?: boolean;
				}): void => {
					if (reply.id !== id) return;
					process.off('message', receive);
					if (reply.pruned)
						return reject(
							new BitcoinCoreRpcError(
								method,
								-1,
								'Block not available (pruned data)'
							)
						);
					resolve(reply.result);
				};
				process.on('message', receive);
				process.send!({ id, method, params });
			});
		const core = {
			rpc,
			withRpcConnection: <T>(run: (client: Core) => Promise<T>): Promise<T> =>
				run({ rpc })
		};
		requestSharedLndRegtestBlock(
			core,
			job.gap,
			job.directory,
			job.source,
			null,
			15000
		).then(
			(outcome) => process.send!({ outcome }, () => process.disconnect()),
			(error: Error) =>
				process.send!({ failure: error.message }, () => process.disconnect())
		);
	});
}
