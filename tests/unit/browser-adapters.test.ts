import assert from 'node:assert/strict';
import { address, crypto, networks, Transaction } from 'bitcoinjs-lib';
import { EsploraChain } from '../../src/browser/chain';
import { BrowserLndWallet } from '../../src/browser/wallet';

const GENESIS =
	'0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const TIP_HASH = 'cc'.repeat(32);
const NODE = '02' + 'ab'.repeat(32);
const PREIMAGE = Buffer.alloc(32, 7);
const HASH = crypto.sha256(PREIMAGE);
const SCRIPT = Buffer.from('0020' + 'aa'.repeat(32), 'hex');
const DESTINATION = address.fromOutputScript(SCRIPT, networks.regtest);
const ENDPOINT = 'https://example.invalid/api';
const OPTIONS = {
	url: ENDPOINT,
	network: 'regtest' as const,
	macaroonHex: '0123abcdef'
};

function transaction(parent = Buffer.alloc(32, 1)): Transaction {
	const tx = new Transaction();
	tx.addInput(parent, 0);
	tx.addOutput(SCRIPT, 50000);
	return tx;
}

const TX = transaction();
const ID = TX.getId();
const SPEND = transaction(TX.getHash());

function fixture(): { routes: Map<string, unknown>; calls: Request[] } {
	const routes = new Map<string, unknown>([
		['/block-height/0', GENESIS],
		['/block-height/100', TIP_HASH],
		['/blocks/tip/height', '101'],
		['/tx/' + ID + '/hex', TX.toHex()],
		['/tx/' + ID + '/outspend/0', { spent: false }],
		[
			'/tx/' + ID + '/status',
			{ confirmed: true, block_height: 100, block_hash: TIP_HASH }
		],
		['/tx', ID],
		[
			'/address/' + DESTINATION + '/utxo',
			[{ txid: ID, vout: 0, value: 50000 }]
		],
		['/fee-estimates', { '2': 3.5 }],
		[
			'/v1/getinfo',
			{
				identity_pubkey: NODE,
				chains: [{ network: 'regtest', chain: 'bitcoin' }]
			}
		],
		['/v1/newaddress?type=WITNESS_PUBKEY_HASH', { address: DESTINATION }],
		['/v1/transactions', { txid: ID }],
		[
			'/v1/channels/transactions',
			{ payment_preimage: PREIMAGE.toString('base64') }
		]
	]);
	const calls: Request[] = [];
	globalThis.fetch = async (url, init): Promise<Response> => {
		const request = new Request(url, init);
		calls.push(request);
		const reply = routes.get(request.url.slice(ENDPOINT.length));
		if (reply === undefined)
			return new Response('unavailable', { status: 404 });
		if (reply instanceof Response) return reply;
		return typeof reply === 'string'
			? new Response(reply)
			: Response.json(reply);
	};
	return { routes, calls };
}

describe('browser swap adapters', function () {
	const originalFetch = globalThis.fetch;
	afterEach(function () {
		globalThis.fetch = originalFetch;
	});

	it('accepts HTTPS endpoints and limits HTTP to regtest loopback', function () {
		for (const url of [
			'http://node.example',
			'https://token@node.example',
			'https://node.example/?secret=x',
			'https://node.example/#x'
		]) {
			assert.throws(() => new BrowserLndWallet({ ...OPTIONS, url }), /HTTPS/);
			assert.throws(() => new EsploraChain(url, 'regtest'), /HTTPS/);
		}
		assert.throws(
			() => new EsploraChain('http://127.0.0.1', 'mainnet'),
			/HTTPS/
		);
		new BrowserLndWallet({ ...OPTIONS, url: 'http://localhost:8080' }).close();
		new EsploraChain('http://[::1]:8080', 'regtest').close();
		assert.throws(
			() => new BrowserLndWallet({ ...OPTIONS, macaroonHex: 'xyz' }),
			/macaroon/
		);
	});

	it('verifies genesis before any transaction request or broadcast', async function () {
		const { calls } = fixture();
		const chain = new EsploraChain(ENDPOINT, 'mainnet');
		await assert.rejects(chain.broadcast(TX.toHex()), /network mismatch/);
		assert.deepEqual(
			calls.map((r) => r.url),
			[ENDPOINT + '/block-height/0']
		);
	});

	it('checks raw bytes, funding outputs, depth, spender, fee estimate and broadcast', async function () {
		const { routes, calls } = fixture();
		const chain = new EsploraChain(ENDPOINT + '/', 'regtest');
		await chain.verifyNetwork();
		assert.equal(await chain.currentHeight(), 101);
		assert.equal(await chain.getTransaction('00'.repeat(32)), null);
		assert.deepEqual(await chain.findOutputs(SCRIPT), [
			{ txidHex: ID, vout: 0, height: 100, valueSat: 50000n }
		]);
		assert.deepEqual(await chain.getOutput(ID, 0), {
			valueSat: 50000n,
			script: SCRIPT,
			height: 100,
			confirmations: 2
		});
		assert.equal(await chain.confirmations(ID), 2);
		routes.set('/tx/' + ID + '/status', { confirmed: false });
		assert.equal(await chain.confirmations(ID), 0);
		routes.set('/tx/' + ID + '/outspend/0', {
			spent: true,
			txid: SPEND.getId()
		});
		routes.set('/tx/' + SPEND.getId() + '/hex', SPEND.toHex());
		assert.equal(await chain.getOutput(ID, 0), null);
		assert.equal(await chain.findSpender(ID, 0, SCRIPT), SPEND.getId());
		assert.equal(await chain.estimateFeeRateSatPerVb(2), 3.5);
		assert.equal(await chain.estimateFeeRateSatPerVb(6), null);
		assert.equal(await chain.broadcast(TX.toHex()), ID);
		const sent = calls[calls.length - 1];
		assert.equal(sent.method, 'POST');
		assert.equal(await sent.text(), TX.toHex());
		assert.equal(sent.headers.has('Grpc-Metadata-macaroon'), false);
	});

	it('rejects inconsistent data instead of assuming the contract can be spent', async function () {
		const { routes } = fixture();
		const chain = new EsploraChain(ENDPOINT, 'regtest');
		routes.set('/tx', SPEND.getId());
		await assert.rejects(chain.broadcast(TX.toHex()), /ID mismatch/);
		routes.set('/block-height/100', 'aa'.repeat(32));
		await assert.rejects(chain.confirmations(ID), /chain status/);
		routes.set('/tx/' + ID + '/outspend/0', {});
		await assert.rejects(chain.getOutput(ID, 0), /outspend status/);
		routes.set('/tx/' + ID + '/outspend/0', { spent: true, txid: ID });
		await assert.rejects(
			chain.findSpender(ID, 0, SCRIPT),
			/spending transaction/
		);
		routes.set('/tx/' + ID + '/hex', SPEND.toHex());
		await assert.rejects(chain.getTransaction(ID), /ID mismatch/);
	});

	it('finds spent swap outputs in address history and rejects malformed hints', async function () {
		const { routes } = fixture();
		const chain = new EsploraChain(ENDPOINT, 'regtest');
		const path = '/address/' + DESTINATION + '/txs';
		const funding = {
			txid: ID,
			status: { confirmed: true, block_height: 100 },
			vout: [{ scriptpubkey: SCRIPT.toString('hex'), value: 50000 }]
		};
		routes.set('/address/' + DESTINATION + '/utxo', []);
		routes.set(path, [
			{
				...funding,
				txid: SPEND.getId(),
				vout: [{ scriptpubkey: '00', value: 100 }]
			},
			funding
		]);
		assert.deepEqual(await chain.findOutputs(SCRIPT), []);
		assert.deepEqual(await chain.findFundingHistory(SCRIPT), [
			{ txidHex: ID, vout: 0, height: 100, valueSat: 50000n }
		]);
		routes.set(path, [{ ...funding, txid: 'bad' }]);
		await assert.rejects(chain.findFundingHistory(SCRIPT), /transaction ID/);
		routes.set(path, [
			{
				...funding,
				vout: [{ scriptpubkey: SCRIPT.toString('hex'), value: -1 }]
			}
		]);
		await assert.rejects(chain.findFundingHistory(SCRIPT), /funding value/);
	});

	it('binds the LND session to its network and identity before sending', async function () {
		const { routes, calls } = fixture();
		const wallet = new BrowserLndWallet(OPTIONS);
		assert.equal(await wallet.connect(), NODE);
		assert.equal(JSON.stringify(wallet).includes(OPTIONS.macaroonHex), false);
		assert.equal(
			calls[0].headers.get('Grpc-Metadata-macaroon'),
			OPTIONS.macaroonHex
		);
		assert.equal(calls[0].redirect, 'error');
		assert.equal(calls[0].credentials, 'omit');
		assert.equal(calls[0].cache, 'no-store');
		routes.set('/v1/getinfo', {
			identity_pubkey: NODE,
			chains: [{ network: 'mainnet' }]
		});
		await assert.rejects(
			wallet.fund(DESTINATION, 1n, { label: 'test' }),
			/network mismatch/
		);
		routes.set('/v1/getinfo', {
			identity_pubkey: '03' + 'ab'.repeat(32),
			chains: [{ network: 'regtest' }]
		});
		await assert.rejects(
			wallet.payInvoice('invoice', { maxFeeSat: 1n, timeoutSeconds: 20 }),
			/identity mismatch/
		);
		assert.ok(calls.every((r) => r.method === 'GET'));
		wallet.close();
		await assert.rejects(wallet.connect(), /closed/);
	});

	it('pays within the fee cap, pages through history and recovers a funding outpoint', async function () {
		const { routes, calls } = fixture();
		const wallet = new BrowserLndWallet(OPTIONS);
		assert.deepEqual(await wallet.newDestinationScript(), SCRIPT);
		const paid = await wallet.payInvoice('invoice', {
			maxFeeSat: 7n,
			timeoutSeconds: 60
		});
		assert.deepEqual(paid, { status: 'succeeded', preimage: PREIMAGE });
		const request = calls.find((r) =>
			r.url.endsWith('/v1/channels/transactions')
		)!;
		assert.deepEqual(await request.json(), {
			payment_request: 'invoice',
			fee_limit: { fixed: '7' },
			allow_self_payment: false
		});
		const path =
			'/v1/payments?include_incomplete=true&reversed=true&max_payments=100&index_offset=';
		routes.set(path + '0', {
			payments: [{ payment_hash: ID, status: 'FAILED' }],
			first_index_offset: '8'
		});
		routes.set(path + '8', {
			payments: [{ payment_hash: HASH.toString('hex'), status: 'IN_FLIGHT' }]
		});
		assert.deepEqual(await wallet.trackPayment(HASH), { status: 'pending' });
		assert.deepEqual(
			await wallet.fund(DESTINATION, 50000n, {
				label: 'swap',
				feeRateSatPerVb: 2.1
			}),
			{ txidHex: ID }
		);
		const fund = calls[calls.length - 1];
		assert.deepEqual(await fund.json(), {
			addr: DESTINATION,
			amount: '50000',
			label: 'swap',
			min_confs: 1,
			spend_unconfirmed: false,
			sat_per_vbyte: '3'
		});
		routes.set('/v1/transactions?start_height=0&end_height=-1', {
			transactions: [{ tx_hash: ID, label: 'swap', raw_tx_hex: TX.toHex() }]
		});
		assert.deepEqual(await wallet.findFunding(DESTINATION, 'swap'), {
			txidHex: ID,
			vout: 0
		});
	});

	it('mints an invoice, accounts for held HTLCs, and verifies settlement', async function () {
		const { routes, calls } = fixture();
		const wallet = new BrowserLndWallet(OPTIONS);
		const path = '/v1/invoice/' + HASH.toString('hex');
		const r_hash = HASH.toString('base64');
		routes.set('/v1/invoices', { payment_request: 'invoice', r_hash });
		const invoice = await wallet.createInvoice({
			amountMsat: 50000000n,
			description: 'swap',
			expirySeconds: 600,
			minFinalCltvExpiry: 40
		});
		assert.deepEqual(invoice, { bolt11: 'invoice', paymentHash: HASH });
		assert.deepEqual(await calls[calls.length - 1].json(), {
			value_msat: '50000000',
			memo: 'swap',
			expiry: '600',
			cltv_expiry: '40',
			private: false
		});
		assert.equal((await wallet.lookupInvoice(HASH)).state, 'unknown');
		routes.set(path, {
			r_hash,
			state: 'OPEN',
			creation_date: String(Math.floor(Date.now() / 1000)),
			expiry: '600',
			htlcs: []
		});
		assert.equal((await wallet.lookupInvoice(HASH)).state, 'open');
		routes.set(path, {
			r_hash,
			state: 'OPEN',
			htlcs: [{ state: 'ACCEPTED' }, { state: 'CANCELED' }]
		});
		assert.deepEqual(await wallet.lookupInvoice(HASH), {
			state: 'accepted',
			htlcsInFlight: 1
		});
		routes.set(path, { r_hash, state: 'CANCELED', preimage_released: true });
		assert.equal((await wallet.lookupInvoice(HASH)).state, 'accepted');
		routes.set(path, { r_hash, state: 'SETTLED', r_preimage: r_hash });
		await assert.rejects(wallet.lookupInvoice(HASH), /preimage/);
		routes.set(path, {
			r_hash,
			state: 'SETTLED',
			r_preimage: PREIMAGE.toString('base64')
		});
		assert.deepEqual(await wallet.lookupInvoice(HASH), {
			state: 'settled',
			preimage: PREIMAGE,
			htlcsInFlight: 0
		});
	});
});
