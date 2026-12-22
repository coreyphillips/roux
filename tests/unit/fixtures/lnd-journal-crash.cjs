// Only patch the disposable child. Exercise the real file replacement.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { FileStorage } = require('../../../src/storage');
const [file, boundary] = process.argv.slice(2);
const sync = fs.fsyncSync;
const rename = fs.renameSync;
let fileSynced = false;
let replaced = false;
fs.fsyncSync = (fd) => {
	if (fs.fstatSync(fd).isDirectory()) {
		assert(replaced);
		if (boundary === 'directory-error') throw new Error('directory-error');
	} else {
		assert(!replaced);
		if (boundary === 'file-error') throw new Error('file-error');
		sync(fd);
		fileSynced = true;
		return;
	}
	sync(fd);
};
fs.renameSync = (from, to) => {
	assert.equal(to, file);
	assert(fileSynced);
	assert.equal(fs.statSync(from).mode & 0o777, 0o600);
	if (boundary === 'before') process.kill(process.pid, 'SIGKILL');
	rename(from, to);
	replaced = true;
	if (boundary === 'hold') {
		process.send('replaced');
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);
		assert.fail('Parent did not interrupt the writer');
	}
	if (boundary === 'after') process.kill(process.pid, 'SIGKILL');
};
try {
	new FileStorage(file).commitWalletData([
		{ key: 'request', expected: null, value: 'reserved' },
		{ key: 'coin', expected: null, value: 'owner' }
	]);
	assert.fail('Missing interruption');
} catch (error) {
	assert.equal(error.message, boundary);
}
