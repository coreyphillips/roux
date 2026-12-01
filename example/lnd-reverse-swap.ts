import { runSwapExample } from './swap';

runSwapExample('lnd', 'reverse').catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
