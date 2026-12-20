import { spawnSync } from 'node:child_process';
import { ILndBackupFields } from '../../../src/lnd';

/** The local test reader uses LND's own parser. Pass the backup on stdin,
 * never as an argument, environment variable, log entry or network message. */
export async function readBackup(
	backup: string,
	publicKey: string
): Promise<ILndBackupFields> {
	const result = spawnSync('read-regtest-scb', [], {
		input: JSON.stringify({ backup, publicKey }),
		encoding: 'utf8',
		timeout: 10000,
		maxBuffer: 65536
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error('Local LND backup reader rejected the backup');
	return JSON.parse(result.stdout);
}
