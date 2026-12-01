import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
	BeignetClient,
	BitcoinCoreChain,
	FileStorage,
	NoisePeerLink,
	createClnClient,
	createLndClient,
	parseNodeUri,
	toBeignetNetwork
} from '../src';
import type {
	IReverseSwapRecord,
	ISubmarineSwapRecord,
	RouxNetwork
} from '../src';

type NodeKind = 'lnd' | 'cln';
type Direction = 'reverse' | 'submarine';

function required(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required`);
	return value;
}

function endpoint(
	value: string,
	defaultPort: number
): { host: string; port: number } {
	const url = new URL(`tcp://${value}`);
	return {
		host: url.hostname.replace(/^\[|\]$/g, ''),
		port: Number(url.port || defaultPort)
	};
}

function swapClient(node: NodeKind, providerUri: string): BeignetClient {
	const network = (process.env.NETWORK ?? 'regtest') as RouxNetwork;
	toBeignetNetwork(network);
	const rpcPort = {
		regtest: 18443,
		signet: 38332,
		testnet: 18332,
		mainnet: 8332
	}[network];
	const chain = new BitcoinCoreChain({
		...endpoint(process.env.BITCOIN_RPC ?? '127.0.0.1', rpcPort),
		user: required('BITCOIN_RPC_USER'),
		pass: required('BITCOIN_RPC_PASS'),
		wallet: process.env.BITCOIN_RPC_WALLET
	});
	const storage = new FileStorage(
		process.env.SWAP_STORE ?? join(homedir(), '.roux', 'swaps.json')
	);
	const prefix = node.toUpperCase();
	const caPath = process.env[`${prefix}_CA`];
	const rest = {
		...endpoint(
			process.env[`${prefix}_REST`] ?? '127.0.0.1',
			node === 'lnd' ? 8080 : 3010
		),
		ca: caPath ? readFileSync(caPath) : undefined,
		rejectUnauthorized: !(
			network === 'regtest' && process.env.NODE_TLS_INSECURE === '1'
		),
		network
	};
	const iroh = parseNodeUri(providerUri).iroh;
	// The provider associates swaps with the authenticated peer. Reuse this key on restart.
	let link: NoisePeerLink | undefined;
	if (iroh) {
		const key = required('ROUX_PEER_KEY');
		if (!/^[0-9a-f]{64}$/i.test(key))
			throw new Error('ROUX_PEER_KEY must be a 32-byte hex key');
		link = new NoisePeerLink({ network, privateKey: Buffer.from(key, 'hex') });
	}
	const options = { ...rest, storage, chain, link };
	if (node === 'lnd') {
		return createLndClient({
			...options,
			macaroonHex: required('LND_MACAROON')
		});
	}
	return createClnClient({ ...options, rune: required('CLN_RUNE') });
}

function showResult(record: IReverseSwapRecord | ISubmarineSwapRecord): void {
	console.log('swap', record.swapIdHex, record.state);
	if ('claim' in record && record.claim?.confirmedTxidHex) {
		console.log('claim transaction', record.claim.confirmedTxidHex);
	}
	if ('refund' in record && record.refund?.confirmedTxidHex) {
		console.log('refund transaction', record.refund.confirmedTxidHex);
	}
}

async function resume(
	client: BeignetClient,
	direction: Direction
): Promise<void> {
	if (direction === 'reverse') {
		const report = await client.swaps.reverse.resume();
		for (const swap of report.needsPayment)
			console.log('awaiting payment authorization', swap.swapIdHex);
		for (const error of report.errors) console.error('recovery failed', error);
		if (report.errors.length) process.exitCode = 1;
		await Promise.all(
			report.resumed.map(async (swap) => showResult(await swap.run()))
		);
	} else {
		const report = await client.swaps.submarine.resume();
		for (const swap of report.needsFunding)
			console.log('awaiting funding', swap.swapIdHex);
		for (const swap of report.fundingUnknown)
			console.log('check wallet for funding', swap.swapIdHex);
		for (const error of report.errors) console.error('recovery failed', error);
		if (report.errors.length) process.exitCode = 1;
		await Promise.all(
			report.resumed.map(async (swap) =>
				showResult(await swap.run({ fund: false }))
			)
		);
	}
}

export async function runSwapExample(
	node: NodeKind,
	direction: Direction
): Promise<void> {
	const uri = required('BEIGNET_PROVIDER');
	const client = swapClient(node, uri);
	try {
		if (process.env.RESUME === '1') {
			await client
				.connect(uri)
				.catch((err) =>
					console.error('provider connection failed', err.message)
				);
			await resume(client, direction);
			return;
		}
		const { pubkeyHex } = await client.connect(uri);
		const amountSat = BigInt(process.env.AMOUNT_SATS ?? '100000');
		const maxTotalFeeSat = process.env.MAX_FEE_SATS
			? BigInt(process.env.MAX_FEE_SATS)
			: undefined;
		const quote = await client.swaps.quote(pubkeyHex, {
			direction,
			amountSat,
			maxTotalFeeSat
		});
		console.log('quoted provider fee (sat)', quote.totalFeeSat.toString());
		if (!quote.accepted || !quote.withinPolicy)
			throw new Error(quote.reason ?? 'Quote outside policy');
		const params = { amountSat, maxTotalFeeSat };
		const swap =
			direction === 'reverse'
				? await client.swaps.reverse.create(pubkeyHex, params)
				: await client.swaps.submarine.create(pubkeyHex, {
						...params,
						invoice: process.env.INVOICE
				  });
		console.log('created', swap.swapIdHex, swap.record().htlcAddress);
		showResult(await swap.run());
	} finally {
		await client.close();
	}
}
