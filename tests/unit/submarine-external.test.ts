import assert from 'node:assert/strict';
import { Transaction } from 'bitcoinjs-lib';
import { MemoryStorage, SubmarineSwap, SwapClient } from '../../src';
import { SUBMARINE_SWAP_STORAGE_KEY } from '../../src/swaps/store';
import { ISwapFundingCandidate } from '../../src/swaps/types';
import { FakeProvider } from '../swaps/fake-provider';
import { linkPair } from '../swaps/fake-link';
import { MockChain } from '../swaps/mock-chain';
import { FakePayer } from '../swaps/fake-payer';
import { FakeFunder } from '../swaps/fake-funder';

/** Model an explorer whose UTXO endpoint cannot find an old spent deposit. */
class HistoryChain extends MockChain {
	async findFundingHistory(script: Buffer): Promise<ISwapFundingCandidate[]> {
		return super.findOutputs(script);
	}

	async findOutputs(script: Buffer): Promise<ISwapFundingCandidate[]> {
		const outputs: ISwapFundingCandidate[] = [];
		for (const c of await super.findOutputs(script)) {
			if (await this.getOutput(c.txidHex, c.vout)) outputs.push(c);
		}
		return outputs;
	}
}

class Scene {
	private readonly pair = linkPair();
	readonly provider = new FakeProvider(this.pair.provider);
	readonly chain = new HistoryChain();
	readonly receiver = new FakePayer();
	readonly sender = new FakeFunder(this.chain);
	readonly storage = new MemoryStorage();
	readonly open = (withWallet = false): SwapClient =>
		new SwapClient({
			link: this.pair.client,
			network: 'regtest',
			chain: this.chain,
			storage: this.storage,
			policy: { replyTimeoutMs: 500 },
			...(withWallet ? { payer: this.receiver, funder: this.sender } : {})
		});
	readonly params = {
		amountSat: 100_000,
		invoice: this.receiver.supplyInvoice(99_400_000n),
		maxTotalFeeSat: 600,
		refundDestinationScript: this.receiver.destination,
		externalInvoice: true
	};
	readonly client = this.open();
}

describe('external submarine invoice', function () {
	it('requires opt-in, a valid invoice, correct fees and a refund destination', async function () {
		const { client, params, provider, receiver } = new Scene();
		const create = (patch: Partial<typeof params>): Promise<SubmarineSwap> =>
			client.submarine.create(provider.id, { ...params, ...patch });
		await assert.rejects(
			create({ externalInvoice: 'true' as unknown as boolean }),
			/must be a boolean/
		);
		await assert.rejects(create({ externalInvoice: false }), /lookupInvoice/);
		await assert.rejects(create({ invoice: undefined }), /supplied invoice/);
		await assert.rejects(
			create({ refundDestinationScript: undefined }),
			/refund destination/
		);
		await assert.rejects(
			create({ refundDestinationScript: Buffer.alloc(0) }),
			/native/
		);
		await assert.rejects(create({ invoice: 'invalid' }), /decode/);
		await assert.rejects(
			create({ invoice: receiver.supplyInvoice(99_400_001n) }),
			/whole-satoshi/
		);
		await assert.rejects(
			create({ invoice: receiver.supplyInvoice(99_400_000n, 40, 60) }),
			/expires/
		);
		await assert.rejects(create({ maxTotalFeeSat: 599 }), /ceiling/);
		await assert.rejects(create({ amountSat: 99999 }), /leave a fee/);
		assert.equal(client.submarine.list().length, 0);
		const swap = await create({});
		assert.equal(swap.record().invoiceSource, 'external');
		assert.equal(swap.record().invoice, undefined);
		await swap.checkExternalFunding();
		await assert.rejects(create({}), /already exists/);
		assert.equal(receiver.lookups.length, 0);
	});

	it('rechecks the remaining lifetime and tighter provider CLTV ceiling before displaying a deposit', async function () {
		const { client, params, provider, chain } = new Scene();
		const swap = await client.submarine.create(provider.id, params);
		const record = swap.record();
		assert.equal(record.minInvoiceExpirySeconds, 600);
		const now = Date.now;
		try {
			Date.now = (): number => (record.invoiceExpiresAt - 599) * 1000;
			await assert.rejects(swap.checkExternalFunding(), /close to expiry/);
		} finally {
			Date.now = now;
		}
		chain.height =
			record.paymentCeilingHeight! -
			record.invoiceFinalCltv -
			record.providerFundingConfirmations -
			client.policy.routeBudgetBlocks -
			3;
		await swap.checkExternalFunding();
		chain.height++;
		await assert.rejects(swap.checkExternalFunding(), /payment ceiling/);
	});

	it('never requests a second payment after a lost deposit, and still discovers its replacement', async function () {
		const { client, params, provider, chain, sender, open } = new Scene();
		const swap = await client.submarine.create(provider.id, params);
		const address = swap.record().htlcAddress;
		const original = await sender.fund(address, 100_000n, {
			label: 'original'
		});
		await swap.tick();
		assert.equal(swap.record().externalDepositSeen, true);
		chain.evict(original.txidHex);
		await swap.tick();
		assert.equal(swap.state, 'CREATED');
		await assert.rejects(swap.checkExternalFunding(), /no longer awaiting/);
		await client.stop();
		const next = open();
		const report = await next.submarine.resume({ fund: true });
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.needsFunding, []);
		const restored = report.resumed[0];
		await assert.rejects(restored.checkExternalFunding(), /no longer awaiting/);
		const replacement = await sender.fund(address, 100_000n, {
			label: 'replacement'
		});
		chain.mine();
		await restored.tick();
		assert.equal(restored.record().funding?.txidHex, replacement.txidHex);
		assert.equal(restored.state, 'FUNDED');
	});

	it('keeps a short deposit separate from funding, and recovers only by manual refund', async function () {
		const { client, params, provider, chain, sender, storage, open } =
			new Scene();
		const swap = await client.submarine.create(provider.id, params);
		const backup = storage.loadWalletData(SUBMARINE_SWAP_STORAGE_KEY)!;
		const sent = await sender.fund(swap.record().htlcAddress, 99_999n, {
			label: 'short'
		});
		const requests = provider.received.length;
		let notified = false;
		client.submarine.onChange(({ record }) => {
			notified = !!record.shortDeposit;
		});
		chain.mine();
		await swap.tick();
		assert.equal(notified, true);
		assert.equal(swap.state, 'CREATED');
		assert.equal(swap.record().funding, undefined);
		assert.equal(swap.record().shortDeposit?.txidHex, sent.txidHex);
		assert.equal(swap.record().shortDeposit?.valueSat, '99999');
		assert.equal(swap.record().externalDepositSeen, true);
		assert.equal((await swap.status()).fundingConfirmations, null);
		await assert.rejects(swap.checkExternalFunding(), /no longer awaiting/);
		await assert.rejects(
			swap.refund({ allowUnknownInvoice: true }),
			/not reached/
		);
		await client.stop();
		chain.height = swap.record().refundHeight;
		const next = open();
		const report = await next.submarine.resume();
		assert.deepEqual(report.errors, []);
		assert.deepEqual(report.needsFunding, []);
		const restored = report.resumed[0];
		await assert.rejects(
			restored.refund(),
			/confirm that the external invoice/
		);
		assert.deepEqual(chain.broadcasts, []);
		const txid = await restored.refund({ allowUnknownInvoice: true });
		const tx = chain.txs.get(txid)!.tx;
		assert.deepEqual(tx.outs[0].script, params.refundDestinationScript);
		assert.equal(
			tx.outs[0].value,
			99_999 - Number(restored.record().refund!.attempts[0].feeSat)
		);
		chain.mine();
		await restored.tick();
		assert.equal(restored.state, 'REFUNDED');
		await next.stop();
		storage.saveWalletData(SUBMARINE_SWAP_STORAGE_KEY, backup);
		const recovered = open();
		assert.equal((await recovered.submarine.resume()).terminal, 1);
		assert.equal(recovered.submarine.get(swap.swapIdHex)!.state, 'REFUNDED');
		assert.deepEqual(chain.broadcasts, [txid]);
		assert.equal(provider.received.length, requests);
	});

	it('does not touch a configured wallet or weaken the default node checks', async function () {
		const { client, params, provider, receiver, sender, open } = new Scene();
		const swap = await client.submarine.create(provider.id, params);
		const connected = open(true);
		const resumed = await connected.submarine.resume({ fund: true });
		assert.deepEqual(resumed.errors, []);
		assert.equal(resumed.needsFunding[0].swapIdHex, swap.swapIdHex);
		await assert.rejects(resumed.needsFunding[0].fund(), /manual funding/);
		assert.equal(receiver.lookups.length, 0);
		assert.equal(sender.calls.length, 0);
		const other = new FakePayer().supplyInvoice(99_400_000n);
		await assert.rejects(
			connected.submarine.create(provider.id, {
				...params,
				invoice: other,
				externalInvoice: false
			}),
			/only an open invoice/
		);
		assert.equal(receiver.lookups.length, 1);
	});

	it('checks the actual claim signature before resolving a deposit spent while offline', async function () {
		const { client, params, provider, receiver, sender, chain, open } =
			new Scene();
		const swap = await client.submarine.create(provider.id, params);
		await client.stop();
		const { txidHex } = await sender.fund(swap.record().htlcAddress, 100_000n, {
			label: 'manual'
		});
		chain.mine();
		const preimage = provider.pay(receiver, swap.swapIdHex);
		const claimId = provider.claim(chain, swap.swapIdHex);
		chain.mine();
		provider.stop();
		const claim = chain.txs.get(claimId)!.tx;
		const signature = claim.ins[0].witness[0];
		claim.ins[0].witness[0] = Buffer.alloc(72);
		const next = open();
		const report = await next.submarine.resume();
		assert.deepEqual(report.errors, []);
		const restored = next.submarine.get(swap.swapIdHex)!;
		assert.equal(restored.record().funding?.txidHex, txidHex);
		assert.equal(restored.record().settledBy, undefined);
		assert.equal(restored.record().invoice, undefined);
		claim.ins[0].witness[0] = signature;
		await restored.tick();
		assert.equal(restored.state, 'SETTLED');
		assert.equal(restored.record().settledBy, 'chain');
		assert.equal(restored.record().resolution?.txidHex, claimId);
		assert.equal(restored.record().invoice?.state, 'unknown');
		assert.equal(
			restored.record().invoice?.preimageHex,
			preimage.toString('hex')
		);
		assert.equal(receiver.lookups.length, 0);
	});

	it('recovers a late deposit, requires manual refund approval and recognizes its confirmed spend from the initial backup', async function () {
		const { client, params, provider, sender, chain, open, storage } =
			new Scene();
		const swap = await client.submarine.create(provider.id, params);
		const backup = storage.loadWalletData(SUBMARINE_SWAP_STORAGE_KEY)!;
		chain.height = swap.record().refundHeight + 1;
		await swap.tick();
		await assert.rejects(swap.checkExternalFunding(), /too late/);
		await client.stop();
		const next = open();
		const report = await next.submarine.resume();
		assert.deepEqual(report.errors, []);
		assert.equal(report.needsFunding.length, 0);
		assert.equal(report.resumed.length, 1);
		await sender.fund(swap.record().htlcAddress, 100_000n, { label: 'late' });
		chain.mine();
		const restored = report.resumed[0];
		await restored.tick();
		assert.equal(restored.state, 'FUNDED');
		await assert.rejects(
			restored.refund(),
			/confirm that the external invoice/
		);
		assert.equal(chain.broadcasts.length, 0);
		const refundId = await restored.refund({ allowUnknownInvoice: true });
		const refund = Transaction.fromHex(
			restored.record().refund!.attempts[0].rawHex
		);
		assert.deepEqual(refund.outs[0].script, params.refundDestinationScript);
		assert.equal(refund.locktime, swap.record().refundHeight);
		await next.stop();
		chain.mine();
		storage.saveWalletData(SUBMARINE_SWAP_STORAGE_KEY, backup);
		const recovered = open();
		const spend = chain.txs.get(refundId)!.tx;
		spend.ins[0].witness[0] = Buffer.alloc(72);
		assert.equal((await recovered.submarine.resume()).terminal, 0);
		spend.ins[0].witness[0] = refund.ins[0].witness[0];
		const handle = recovered.submarine.get(swap.swapIdHex)!;
		await handle.tick();
		const final = handle.record();
		assert.equal(final.state, 'REFUNDED');
		assert.equal(final.resolution?.txidHex, refundId);
		assert.deepEqual(chain.broadcasts, [refundId]);
	});

	it('blocks early refunds and rechecks the unspent output after a racing claim', async function () {
		const { client, params, provider, receiver, sender, chain } = new Scene();
		const swap = await client.submarine.create(provider.id, params);
		await sender.fund(swap.record().htlcAddress, 100_000n, { label: 'manual' });
		chain.mine();
		await swap.tick();
		await assert.rejects(swap.checkExternalFunding(), /no longer awaiting/);
		const refund = (): Promise<string> =>
			swap.refund({ allowUnknownInvoice: true });
		await assert.rejects(refund(), /not reached/);
		chain.height = swap.record().refundHeight;
		chain.feeGate = async (): Promise<void> => {
			provider.pay(receiver, swap.swapIdHex);
			provider.claim(chain, swap.swapIdHex);
		};
		await assert.rejects(refund(), /spent or gone/);
		assert.equal(chain.broadcasts.length, 0);
		await swap.tick();
		assert.equal(swap.state, 'SETTLED');
	});
});
