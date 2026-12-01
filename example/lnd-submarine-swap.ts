import { runSwapExample } from './swap';

runSwapExample('lnd', 'submarine').catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
