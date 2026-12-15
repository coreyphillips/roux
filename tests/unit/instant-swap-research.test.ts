/**
 * Regtest-only experiment inspired by FFOR Variant D, sections 9.5 and 9.6.
 * A provider knows the secret, a browser knows the claim key. Bitcoin
 * signatures and invoices are real. Chain inclusion and Lightning timing are
 * modeled, with no network, wallet, new swap mode or production API.
 */
import assert from 'node:assert/strict';
import { crypto, invoice, swaps } from 'beignet/lightning';
import * as bitcoin from 'bitcoinjs-lib';
import { verifyFundingOutput } from '../../src/swaps/verify';
import { MockChain } from '../swaps/mock-chain';

const network = bitcoin.networks.regtest;
const amount = 100_000;
const fee = 300;
const startingHeight = 1_000;
const refundHeight = startingHeight + 144;
const browserKey = Buffer.alloc(32, 1);
const refundKey = Buffer.alloc(32, 2);
const destination = bitcoin.payments.p2wpkh({
	pubkey: crypto.getPublicKey(Buffer.alloc(32, 3)),
	network
}).output!;

function slot(paymentHash: Buffer): swaps.ISwapFunding {
	const htlc = {
		paymentHash,
		claimPublicKey: crypto.getPublicKey(browserKey),
		refundPublicKey: crypto.getPublicKey(refundKey),
		refundHeight
	};
	const tx = new bitcoin.Transaction();
	tx.addInput(Buffer.alloc(32, 4), 0);
	tx.addOutput(swaps.buildSwapHtlc(htlc, network).outputScript, amount);
	return { htlc, fundingTransaction: tx, outputIndex: 0 };
}

async function confirmed(
	chain: MockChain,
	funding: swaps.ISwapFunding
): Promise<boolean> {
	const { fundingTransaction: tx, outputIndex: vout, htlc } = funding;
	const txidHex = tx.getId();
	const verdict = verifyFundingOutput({
		txidHex,
		tx,
		vout,
		outputScript: swaps.buildSwapHtlc(htlc, network).outputScript,
		onchainAmountSat: BigInt(amount),
		output: await chain.getOutput(txidHex, vout)
	});
	return (
		verdict.ok &&
		verdict.confirmations >= 1 &&
		verdict.valueSat === BigInt(amount)
	);
}

// The browser signs the entire spend before it knows the payment preimage.
// Only the per-slot claim key signs. The receiving wallet is never connected.
function signTemplate(funding: swaps.ISwapFunding): bitcoin.Transaction {
	const { fundingTransaction, outputIndex, htlc } = funding;
	const { witnessScript } = swaps.buildSwapHtlc(htlc, network);
	const tx = new bitcoin.Transaction();
	tx.version = 2;
	tx.addInput(fundingTransaction.getHash(), outputIndex, 0xfffffffd);
	tx.addOutput(destination, amount - fee);
	const type = bitcoin.Transaction.SIGHASH_ALL;
	const digest = tx.hashForWitnessV0(0, witnessScript, amount, type);
	const signature = bitcoin.script.signature.encode(
		crypto.sign(digest, browserKey),
		type
	);
	tx.setWitness(0, [
		signature,
		Buffer.alloc(0),
		Buffer.from([1]),
		witnessScript
	]);
	return tx;
}

// Illustrative necessary timing bound only. The payer would have to enforce
// a cap for every part and retry, including time to recover and confirm.
function hasRecoveryWindow(minFinalDelta: number, payerCap?: number): boolean {
	const recoveryBlocks = 36;
	return (
		payerCap !== undefined &&
		startingHeight + minFinalDelta <= payerCap &&
		payerCap + recoveryBlocks < refundHeight
	);
}

describe('regtest research: pre-funded reverse swap with provider secret', function () {
	const secret = Buffer.alloc(32, 5);
	const hash = bitcoin.crypto.sha256(secret);

	it('requires confirmed, unspent backing and loses that evidence on a reorg', async function () {
		const f = slot(hash);
		const chain = new MockChain();
		const id = chain.add(f.fundingTransaction);
		assert.equal(await confirmed(chain, f), false);
		chain.mine();
		assert.equal(await confirmed(chain, f), true);
		chain.evict(id);
		assert.equal(await confirmed(chain, f), false);
	});

	it('lets the provider complete the witness with the secret, only to the signed output', function () {
		const f = slot(hash);
		const signed = signTemplate(f);
		const received = bitcoin.Transaction.fromHex(signed.toHex());
		assert.equal(
			bitcoin.script.signature.decode(received.ins[0].witness[0]).hashType,
			bitcoin.Transaction.SIGHASH_ALL
		);
		assert.equal(swaps.extractSwapPreimage(received, f), undefined);
		received.ins[0].witness[1] = Buffer.alloc(32, 6);
		assert.equal(swaps.extractSwapPreimage(received, f), undefined);
		received.ins[0].witness[1] = secret;
		assert.deepEqual(swaps.extractSwapPreimage(received, f), secret);
		assert.equal(received.getId(), signed.getId());
		assert.deepEqual(received.outs, [
			{ script: destination, value: amount - fee }
		]);
		const changed = bitcoin.Transaction.fromHex(received.toHex());
		changed.outs[0].value--;
		assert.equal(swaps.extractSwapPreimage(changed, f), undefined);
		received.outs[0].script = bitcoin.payments.p2wpkh({
			pubkey: f.htlc.refundPublicKey,
			network
		}).output!;
		assert.equal(swaps.extractSwapPreimage(received, f), undefined);
	});

	it('can rebuild a withheld claim from the payer receipt and the backed-up claim key', function () {
		const f = slot(hash);
		const rebuild = (preimage: Buffer): bitcoin.Transaction =>
			swaps.buildSwapClaimTx({
				...f,
				destinationScript: destination,
				feeSatoshis: BigInt(fee),
				privateKey: browserKey,
				preimage
			});
		assert.throws(() => rebuild(Buffer.alloc(32, 7)), /preimage/);
		const recovered = rebuild(secret);
		assert.equal(recovered.getId(), signTemplate(f).getId());
		assert.deepEqual(swaps.extractSwapPreimage(recovered, f), secret);
		// This same spend would be possible *before payment* if the browser
		// generated the secret as it does for ordinary reverse swaps.
	});

	it('admits two final expiries on the same invoice, one allowing a refund before Lightning settlement', async function () {
		const f = slot(hash);
		const chain = new MockChain();
		chain.height = startingHeight;
		chain.add(f.fundingTransaction, startingHeight);
		assert.ok(await confirmed(chain, f));
		const terms = invoice.decode(
			invoice.encode({
				network: invoice.Network.REGTEST,
				timestamp: 1_700_000_000,
				expiry: 600,
				minFinalCltvExpiry: 40,
				amountMsat: 100_300_000n,
				paymentHash: hash,
				paymentSecret: Buffer.alloc(32, 8),
				privateKey: Buffer.alloc(32, 9),
				description: 'Timing experiment'
			})
		);
		// Two possible routes for one payment, launched at the same instant.
		// The signed final delta is a floor. The wall clock expiry limits
		// when payment can start, independent of the final HTLC height.
		const minDelta = terms.minFinalCltvExpiry!;
		const meetsInvoiceTiming = (
			startedAt: number,
			finalHeight: number
		): boolean =>
			startedAt < terms.timestamp + terms.expiry! &&
			finalHeight >= startingHeight + minDelta;
		const early = startingHeight + 60;
		const late = refundHeight + 24;
		const startedAt = terms.timestamp + 1;
		assert.equal(meetsInvoiceTiming(startedAt, early), true);
		assert.equal(meetsInvoiceTiming(startedAt, late), true);
		assert.equal(meetsInvoiceTiming(startedAt, startingHeight + 39), false);
		assert.equal(meetsInvoiceTiming(terms.timestamp + 600, early), false);
		assert.equal(hasRecoveryWindow(minDelta), false);
		assert.equal(hasRecoveryWindow(minDelta, early), true);
		assert.equal(hasRecoveryWindow(minDelta, late), false);

		// Model the late case. The provider still knows a valid fulfillment
		// secret when the refund has already consumed the Bitcoin output.
		const refund = swaps.buildSwapRefundTx({
			...f,
			destinationScript: bitcoin.payments.p2wpkh({
				pubkey: f.htlc.refundPublicKey,
				network
			}).output!,
			feeSatoshis: BigInt(fee),
			privateKey: refundKey
		});
		chain.mine(refund.locktime - chain.height);
		chain.add(refund);
		chain.mine();
		assert.equal(chain.height, refundHeight + 1);
		assert.equal(await confirmed(chain, f), false);
		assert.ok(chain.height < late);
		assert.deepEqual(bitcoin.crypto.sha256(secret), terms.paymentHash);
	});
});
