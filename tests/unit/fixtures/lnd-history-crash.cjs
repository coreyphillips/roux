// Stop the disposable process after the durable anchor commit and before
// either the working copy update or the repaired directory installation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { FileStorage } = require('../../../src/storage');
const {
	readHistory,
	recordAttempt,
	recoverLndRegtestHistory
} = require('../../../src/direct-funding/lnd-history-store');
const [directory, operation, key] = process.argv.slice(2);
const file = join(directory + '.roux-history', 'anchor.json');
const before = fs.readFileSync(file, 'utf8');
const commit = FileStorage.prototype.commitWalletData;
FileStorage.prototype.commitWalletData = function (changes) {
	commit.call(this, changes);
	if (fs.readFileSync(file, 'utf8') !== before)
		process.kill(process.pid, 'SIGKILL');
};
if (operation === 'record') {
	recordAttempt(directory, key, readHistory(directory).epoch, null);
} else {
	assert.equal(operation, 'repair');
	recoverLndRegtestHistory(directory);
}
assert.fail('Missing interruption');
