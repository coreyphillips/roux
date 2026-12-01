import { runSwapExample } from './swap';

runSwapExample('cln', 'submarine').catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
