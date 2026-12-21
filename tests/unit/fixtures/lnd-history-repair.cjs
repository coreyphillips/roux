// Wait until the other repairers have loaded and the working path is absent.
const {
	recoverLndRegtestHistory
} = require('../../../src/direct-funding/lnd-history-store');
process.once('message', (directory) => {
	let result;
	try {
		result = recoverLndRegtestHistory(directory);
	} catch (error) {
		if (!error.message.includes('Set aside')) throw error;
		result = 'occupied';
	}
	process.send(result, () => process.disconnect());
});
process.send('ready');
