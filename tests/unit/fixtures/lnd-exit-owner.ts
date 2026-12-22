/** Local fixture for the mixed journal race. No wallet RPCs. */
import assert from 'node:assert/strict';
import { FileStorage } from '../../../src/storage';
import { ExitJournal, IDecision } from '../../wire/lnd-scb/exit-journal';

const [file, walletFile] = process.argv.slice(2);
process.once('message', (decision: IDecision) => {
	const journal = new ExitJournal(
		new FileStorage(file),
		new FileStorage(walletFile),
		decision,
		false
	);
	const claim = journal.prepare('signing-sweep');
	process.once('message', (action) => {
		assert.equal(action, 'commit');
		let result = 'won';
		try {
			claim();
		} catch (error) {
			result = error.message;
		}
		process.send!(result, () => process.disconnect());
	});
	process.send!('ready');
});
