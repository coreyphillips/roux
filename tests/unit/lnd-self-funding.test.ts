import assert from 'node:assert/strict';
import { pointFromScalar, sign } from '@bitcoinerlab/secp256k1';
import { networks, payments, script, Transaction } from 'bitcoinjs-lib';
import {
	locateOpeningKeys,
	IOpeningEvidence,
	IOpeningSnapshot,
	IOpeningTerms
} from '../../src/direct-funding/lnd-opening';
import {
	checkContributions,
	getLndRegtestFundingStatus,
	ISelfFundingTerms
} from '../../src/direct-funding/lnd-self-funding';
import { MemoryStorage } from '../../src/storage';

const { terms, evidence, snapshot } = require('./lnd-opening.json') as {
	terms: IOpeningTerms;
	evidence: IOpeningEvidence;
	snapshot: IOpeningSnapshot;
};
const tip = '13'.repeat(32);
const bare = Transaction.fromHex(evidence.fundingHex);
const review: ISelfFundingTerms = {
	...terms,
	requestId: '11'.repeat(32),
	expiresAtMs: Number.MAX_SAFE_INTEGER,
	maxMinerFeeSat: 1000,
	payerPoint: Buffer.from(bare.ins[0].hash).reverse().toString('hex') + ':0'
};

// Sign an illustrative input on the captured funding transaction. The mock
// UTXO set below uses test keys and never accesses either wallet.
interface ITestCoin {
	secret: Buffer;
	pubkey: Buffer;
	address: string;
	output: {
		scriptPubKey: { hex: string };
		value: number;
		bestblock: string;
		confirmations: number;
		coinbase: boolean;
	};
}

function coin(n: number, sats: number): ITestCoin {
	const secret = Buffer.alloc(32, n);
	const pubkey = Buffer.from(pointFromScalar(secret, true)!);
	const p2wpkh = payments.p2wpkh({ pubkey, network: networks.regtest });
	return {
		secret,
		pubkey,
		address: p2wpkh.address!,
		output: {
			scriptPubKey: { hex: p2wpkh.output!.toString('hex') },
			value: sats / 1e8,
			bestblock: tip,
			confirmations: 6,
			coinbase: false
		}
	};
}
const payer = coin(1, 101000);
const provider = coin(2, 50000);
function signed(hashType = Transaction.SIGHASH_ALL): Transaction {
	const tx = bare.clone();
	const digest = tx.hashForWitnessV0(
		1,
		payments.p2pkh({ pubkey: provider.pubkey }).output!,
		50000,
		hashType
	);
	tx.setWitness(1, [
		script.signature.encode(
			Buffer.from(sign(digest, provider.secret)),
			hashType
		),
		provider.pubkey
	]);
	return tx;
}
interface IChainView {
	chain: string;
	initialblockdownload: boolean;
	bestblockhash: string;
	ours: boolean;
	theirs: boolean;
	inputs: (ITestCoin['output'] | null)[];
}

function core(): {
	view: IChainView;
	rpc<T>(method: string, params?: unknown[]): Promise<T>;
} {
	const view: IChainView = {
		chain: 'regtest',
		initialblockdownload: false,
		bestblockhash: tip,
		ours: true,
		theirs: false,
		inputs: structuredClone([payer.output, provider.output])
	};
	return {
		view,
		async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
			if (method === 'getblockchaininfo') return view as T;
			if (method === 'gettxout') {
				assert.equal(params[2], true);
				const index = bare.ins.findIndex(
					(i) => Buffer.from(i.hash).reverse().toString('hex') === params[0]
				);
				assert(index >= 0);
				return view.inputs[index] as T;
			}
			if (method === 'getaddressinfo') {
				const local = params[0] === payer.address;
				assert(local || params[0] === provider.address);
				return {
					ismine: local ? view.ours : view.theirs,
					scriptPubKey: (local ? payer : provider).output.scriptPubKey.hex
				} as T;
			}
			throw new Error('Unexpected RPC ' + method);
		}
	};
}

describe('LND self-funding review', () => {
	it('binds the fee to a selected wallet input and a signed provider contribution', async () => {
		const result = await checkContributions(
			core(),
			review,
			bare.toHex(),
			signed().toHex()
		);
		assert.equal(result.feeSat, 1000);
		assert.equal(result.payer.sats, 101000);
		assert.equal(result.tip, tip);
	});
	it('refuses wrong-wallet, unconfirmed, stale and spent inputs', async () => {
		for (const change of [
			{ ours: false },
			{ theirs: true },
			{ chain: 'main' },
			{ initialblockdownload: true }
		]) {
			const node = core();
			Object.assign(node.view, change);
			await assert.rejects(
				checkContributions(node, review, bare.toHex(), signed().toHex()),
				/ownership|regtest/
			);
		}
		for (const index of [0, 1]) {
			for (const delta of [
				null,
				{ confirmations: 0 },
				{ coinbase: true },
				{ bestblock: 'stale' },
				{ scriptPubKey: { hex: '51' } }
			]) {
				const node = core();
				node.view.inputs[index] = delta && {
					...node.view.inputs[index]!,
					...delta
				};
				await assert.rejects(
					checkContributions(node, review, bare.toHex(), signed().toHex()),
					/coin/
				);
			}
		}
	});
	it('rejects expired, switched and over-budget reviews', async () => {
		for (const change of [
			{ expiresAtMs: Date.now() },
			{ maxMinerFeeSat: 999 },
			{ maxMinerFeeSat: Infinity },
			{ payerPoint: terms.point },
			{ localBalanceSat: 99999 }
		]) {
			await assert.rejects(
				checkContributions(
					core(),
					{ ...review, ...change },
					bare.toHex(),
					signed().toHex()
				),
				/expired|fee|payer|contribution/
			);
		}
	});
	it('rejects missing, changed and partial signatures', async () => {
		const wrong = signed();
		wrong.ins[1].witness[0][10] ^= 1;
		for (const tx of [
			bare,
			wrong,
			signed(Transaction.SIGHASH_NONE),
			signed(Transaction.SIGHASH_ALL | Transaction.SIGHASH_ANYONECANPAY)
		]) {
			await assert.rejects(
				checkContributions(core(), review, bare.toHex(), tx.toHex()),
				/Witness|signature|SIGHASH_ALL/
			);
		}
	});
	it('refuses a second output, delayed publication, duplicate input or another transaction', async () => {
		const extra = signed();
		extra.addOutput(Buffer.from('51', 'hex'), 1);
		const locked = signed();
		locked.locktime = 1;
		const duplicate = signed();
		duplicate.ins[1].hash = duplicate.ins[0].hash;
		for (const tx of [extra, locked, duplicate]) {
			await assert.rejects(
				checkContributions(
					core(),
					{ ...review, point: tx.getId() + ':0' },
					bare.toHex(),
					tx.toHex()
				),
				/transaction|payer/
			);
		}
		await assert.rejects(
			checkContributions(core(), review, locked.toHex(), signed().toHex()),
			/changed/
		);
	});
	it('finds different funding and payment indices within a bounded local range', async () => {
		const calls: number[][] = [];
		const derive = async (
			family: number,
			index: number
		): Promise<IOpeningSnapshot['fundingKey']> => {
			calls.push([family, index]);
			const match =
				family === 0 && index === 7
					? snapshot.fundingKey
					: family === 3 && index === 13
					? snapshot.paymentKey
					: undefined;
			return {
				key_loc: { key_family: family, key_index: index },
				raw_key_bytes: match?.raw_key_bytes ?? payer.pubkey.toString('base64')
			};
		};
		const start = { funding: 6, payment: 11 };
		assert.deepEqual(
			await locateOpeningKeys(evidence, { start, count: 3 }, derive),
			{ funding: 7, payment: 13 }
		);
		assert.deepEqual(calls, [
			[0, 6],
			[0, 7],
			[3, 11],
			[3, 12],
			[3, 13]
		]);
		await assert.rejects(
			locateOpeningKeys(evidence, { start, count: 2 }, derive),
			/family 3/
		);
		for (const count of [0, 1.5, 65]) {
			await assert.rejects(
				locateOpeningKeys(evidence, { start, count }, derive),
				/range/
			);
		}
	});
	it('keeps missing outputs unresolved without submitting another transaction', async () => {
		const ledger = new MemoryStorage();
		const row = {
			state: 'signed',
			txid: bare.getId(),
			terms: review,
			hex: signed().toHex()
		};
		const key = 'lnd-self-funding:request:' + review.requestId;
		ledger.saveWalletData(key, JSON.stringify(row));
		const node = core();
		const lookup = {
			async rpc<T>(method: string): Promise<T> {
				if (method === 'getblockchaininfo') return node.view as T;
				assert.equal(method, 'gettxout');
				return null as T;
			}
		};
		const read = (): ReturnType<typeof getLndRegtestFundingStatus> =>
			getLndRegtestFundingStatus(lookup, ledger, review.requestId);
		assert.equal((await read()).output, 'unknown');
		ledger.saveWalletData(key, JSON.stringify({ ...row, txid: tip }));
		await assert.rejects(read(), /Inconsistent/);
	});
});
