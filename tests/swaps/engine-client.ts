/**
 * Run the same provider, fake chain and wallet assertions against the built
 * browser module with ROUX_BROWSER_WIRE=1. The gRPC fixture stays on TCP.
 */
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BeignetClient, MemoryStorage, NoisePeerLink } from '../../src';
import type {
	ISwapChain,
	ISwapChainOutput,
	ISwapCreatedInvoice,
	ISwapFunder,
	ISwapLightningPayer,
	ISwapClientPolicy
} from '../../src';
import type { listeningPeer } from '../df-harness';

export const browserWire = process.env.ROUX_BROWSER_WIRE === '1';
export const transportLabel = browserWire
	? 'WebSocket (browser bundle)'
	: 'TCP';
export type EngineClient = Pick<BeignetClient, 'swaps' | 'close'>;

type Peer = Awaited<ReturnType<typeof listeningPeer>>;
interface IFixtures {
	payer: ISwapLightningPayer;
	funder?: ISwapFunder;
	chain: ISwapChain;
	policy: Partial<ISwapClientPolicy>;
}

// Give the browser client its own Buffer instances. The source-tree fixtures
// produce Node buffers, which the browser's bitcoinjs-lib cannot recognize.
function browserFixtures(
	{ payer, chain, funder, policy }: IFixtures,
	bytes: typeof Buffer
): IFixtures {
	const preimage = <T extends { preimage?: Buffer }>(value: T): T =>
		value.preimage ? { ...value, preimage: bytes.from(value.preimage) } : value;
	return {
		policy,
		funder,
		payer: {
			newDestinationScript: async () =>
				bytes.from(await payer.newDestinationScript!()),
			trackPayment: async (hash) =>
				preimage(await payer.trackPayment(Buffer.from(hash))),
			payInvoice: async (...args) => preimage(await payer.payInvoice(...args)),
			lookupInvoice: async (hash) =>
				preimage(await payer.lookupInvoice!(Buffer.from(hash))),
			createInvoice: async (params): Promise<ISwapCreatedInvoice> => {
				const invoice = await payer.createInvoice!(params);
				return { ...invoice, paymentHash: bytes.from(invoice.paymentHash) };
			}
		},
		chain: {
			currentHeight: () => chain.currentHeight(),
			confirmations: (...args) => chain.confirmations(...args),
			broadcast: (raw) => chain.broadcast(raw),
			findOutputs: (script) => chain.findOutputs!(Buffer.from(script)),
			findSpender:
				chain.findSpender &&
				((txid, index, script): Promise<string | null> =>
					chain.findSpender!(txid, index, Buffer.from(script))),
			getTransaction: async (...args): Promise<Buffer | null> => {
				const tx = await chain.getTransaction(...args);
				return tx && bytes.from(tx);
			},
			getOutput: async (...args): Promise<ISwapChainOutput | null> => {
				const output = await chain.getOutput(...args);
				return output && { ...output, script: bytes.from(output.script) };
			}
		}
	};
}

export async function connectEngineClient(
	peer: Peer,
	fixtures: IFixtures,
	browser: boolean,
	external = false
): Promise<EngineClient> {
	const network = 'regtest';
	if (!browser) {
		const client = new BeignetClient({
			link: new NoisePeerLink({ network }),
			network,
			storage: new MemoryStorage(),
			swaps: external
				? { chain: fixtures.chain, policy: fixtures.policy }
				: fixtures
		});
		await client.connect(`${peer.idHex}@127.0.0.1:${peer.port}`);
		return client;
	}
	const moduleUrl = pathToFileURL(
		join(__dirname, '../../dist/browser.mjs')
	).href;
	const sdk: typeof import('../../src/browser') = await import(moduleUrl);
	assert.notEqual(
		sdk.Buffer,
		Buffer,
		'expected the browser Buffer implementation'
	);
	let port = 0;
	peer.pm.once('listening:ws', (bound: number) => {
		port = bound;
	});
	await peer.pm.listenWebSocket(0, '127.0.0.1');
	assert.ok(port);
	const link = new sdk.BrowserPeerLink({ network });
	try {
		const uri = sdk.parseNodeUri(`${peer.idHex}@ws://127.0.0.1:${port}`);
		await link.connectNode(uri);
		assert.ok(link.isPeerConnected(peer.idHex));
		const swaps = new sdk.SwapClient({
			link,
			network,
			storage: new sdk.MemoryStorage(),
			...browserFixtures(fixtures, sdk.Buffer),
			...(external ? { payer: undefined, funder: undefined } : {})
		});
		return {
			swaps,
			async close(): Promise<void> {
				await swaps.stop();
				await link.close();
			}
		};
	} catch (error) {
		await link.close();
		throw error;
	}
}
