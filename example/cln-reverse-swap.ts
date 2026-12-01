import { runSwapExample } from './swap';

runSwapExample('cln', 'reverse').catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
