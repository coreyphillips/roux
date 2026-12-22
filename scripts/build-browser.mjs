import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
const lightning = dirname(require.resolve('beignet/lightning'));

// The CommonJS Lightning barrel eagerly imports Node listeners, chain sync
// and wallet daemons. Pull just the portable protocol modules into this entry.
const modules = {
	features: ['features/flags'],
	directFunding: ['direct-funding/types'],
	invoice: ['invoice/index'],
	message: ['message/custom'],
	crypto: ['crypto/ecdh', 'crypto/provider'],
	swaps: ['swaps/htlc', 'swaps/transactions', 'swaps/messages', 'swaps/client'],
	transport: [
		'transport/iroh',
		'transport/peer',
		'transport/websocket',
		'transport/peer-uri'
	]
};
await build({
	entryPoints: ['src/browser/index.ts'],
	outfile: 'dist/browser.mjs',
	bundle: true,
	platform: 'browser',
	format: 'esm',
	target: 'es2022',
	external: ['@daviroo/iroh-web'],
	inject: ['scripts/browser-buffer.mjs'],
	alias: {
		buffer: require.resolve('buffer/'),
		events: require.resolve('events/'),
		crypto: './scripts/browser-crypto.mjs'
	},
	plugins: [
		{
			name: 'portable-lightning',
			setup(builder) {
				builder.onResolve({ filter: /^beignet\/lightning$/ }, () => ({
					path: 'protocol',
					namespace: 'beignet'
				}));
				builder.onLoad({ filter: /.*/, namespace: 'beignet' }, () => ({
					resolveDir: lightning,
					contents: Object.entries(modules)
						.map(
							([name, paths]) =>
								`export const ${name} = { ${paths
									.map((path) => `...require('./${path}')`)
									.join(', ')} };`
						)
						.join('\n')
				}));
				// FileStorage and FileSecretProvider are removed by tree shaking.
				// Beignet also has optional, lazy requires for Node TCP and TLS.
				builder.onResolve({ filter: /^(fs|path|net|tls|node:sqlite)$/ }, ({ path }) => ({
					path,
					namespace: 'unavailable',
					sideEffects: false
				}));
				builder.onLoad(
					{ filter: /.*/, namespace: 'unavailable' },
					({ path }) => ({
						contents: `throw new Error("Node ${path} is unavailable in the browser"); module.exports = {};`
					})
				);
			}
		}
	]
});
