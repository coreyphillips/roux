import { expect } from 'chai';
import { message, swaps } from 'beignet/lightning';
import { MemoryStorage, ReverseSwap, SwapClient } from '../../src';
import { FakeProvider } from '../swaps/fake-provider';
import { linkPair } from '../swaps/fake-link';
import { MockChain } from '../swaps/mock-chain';
import { FakePayer } from '../swaps/fake-payer';
import { waitFor } from '../helpers';

const turn = (): Promise<void> =>
	new Promise((resolve) => setImmediate(resolve));

async function fixture(external = true): Promise<{
	pair: ReturnType<typeof linkPair>;
	chain: MockChain;
	open: () => SwapClient;
	client: SwapClient;
	swap: ReverseSwap;
	payer: FakePayer;
	funding: string;
}> {
	const pair = linkPair();
	const provider = new FakeProvider(pair.provider);
	const chain = new MockChain();
	const storage = new MemoryStorage();
	const payer = new FakePayer(storage);
	const open = (): SwapClient =>
		new SwapClient({
			link: pair.client,
			network: 'regtest',
			payer,
			chain,
			storage,
			policy: { statusPollMs: 0, replyTimeoutMs: 30_000 }
		});
	const client = open();
	const swap = await client.reverse.create(provider.id, { amountSat: 100_000 });
	if (external) await swap.expectExternalPayment();
	else void swap.pay();
	const funding = provider.fund(chain, swap.swapIdHex);
	await swap.tick();
	expect(swap.record().claim).to.be.undefined;
	chain.mine();
	provider.knobs.silent = true;
	return { pair, chain, open, client, swap, payer, funding };
}

describe('Reverse swap settlement before claim confirmation', () => {
	it('requires a matching provider settlement and keeps following Bitcoin across restart', async () => {
		const { pair, chain, open, client, swap, funding } = await fixture();
		const reports: string[] = [];
		client.reverse.onChange(({ record }) => {
			if (record.providerSettlement)
				reports.push(record.providerSettlement.claimTxidHex);
		});
		await swap.tick();
		const claim = swap.record().claim!.attempts[0].txidHex;
		const answer = async (
			overrides: Partial<swaps.ISwapStatus>
		): Promise<void> => {
			const request = swaps.decodeSwapStatusRequest(
				pair.client.sent.at(-1)!.payload
			);
			pair.provider.sendCustomMessage(
				pair.client.id,
				message.BeignetCustomSubtype.SWAP_STATUS,
				swaps.encodeSwapStatus({
					...request,
					currentHeight: chain.height,
					found: true,
					state: swaps.SwapWireState.SETTLED,
					fundingTxid: Buffer.from(funding, 'hex'),
					fundingVout: 0,
					resolutionKind: swaps.SwapWireResolutionKind.CLAIM,
					resolutionTxid: Buffer.from(claim, 'hex'),
					...overrides
				})
			);
			await turn();
		};
		for (const mismatch of [
			{ found: false },
			{ state: swaps.SwapWireState.CLAIMED },
			{ swapId: Buffer.alloc(16) },
			{ fundingTxid: Buffer.alloc(32) },
			{ fundingVout: 1 },
			{ resolutionKind: swaps.SwapWireResolutionKind.REFUND },
			{ resolutionTxid: Buffer.alloc(32) }
		]) {
			await answer(mismatch);
			expect(swap.record().providerSettlement).to.be.undefined;
			await swap.tick();
		}
		await answer({});
		expect(reports).to.deep.equal([claim]);
		expect(swap.state).to.equal('CLAIM_BROADCAST');
		expect(swap.record().payment?.status).to.equal('pending');
		expect(swap.record().payment?.preimageHex).to.be.undefined;
		const restored = open().reverse.get(swap.swapIdHex)!;
		expect(restored.record().providerSettlement?.claimTxidHex).to.equal(claim);
		const sent = pair.client.sent.length;
		await restored.tick();
		expect(pair.client.sent.length).to.equal(sent);
		expect(chain.broadcasts).to.deep.equal([claim]);
		chain.mine();
		await restored.tick();
		expect(restored.state).to.equal('CLAIMED');
	});

	it('never treats an unpublished claim as settled or blocks on a silent provider', async () => {
		const { pair, swap, chain } = await fixture();
		chain.failNextBroadcasts = 1;
		const count = pair.client.sent.length;
		await swap.tick();
		expect(pair.client.sent.length).to.equal(count);
		await swap.tick();
		expect(pair.client.sent.length).to.equal(count + 1);
		await swap.tick();
		expect(pair.client.sent.length).to.equal(count + 1);
		expect(pair.client.listeners.size).to.equal(1);
		chain.mine();
		await swap.tick();
		expect(swap.state).to.equal('CLAIMED');
		expect(pair.client.listeners.size).to.equal(0);
		expect(swap.record().providerSettlement).to.be.undefined;
	});

	it('records the correct claim block when a block arrives during a chain check', async () => {
		for (const beforeRead of [true, false]) {
			const { chain, swap } = await fixture();
			await swap.tick();
			const claim = swap.record().claim!.attempts[0].txidHex;
			const expected = chain.height + 1;
			if (!beforeRead) chain.mine();
			const confirmations = chain.confirmations.bind(chain);
			chain.confirmations = async (id): Promise<number | null> => {
				if (id !== claim) return confirmations(id);
				chain.confirmations = confirmations;
				if (beforeRead) chain.mine();
				const depth = await confirmations(id);
				if (!beforeRead) chain.mine();
				return depth;
			};
			await swap.tick();
			expect(swap.state).to.equal('CLAIMED');
			expect(swap.record().claim?.confirmedHeight).to.equal(expected);
		}
	});

	it('releases an outstanding status listener when parked', async () => {
		const { pair, swap } = await fixture();
		await swap.tick();
		expect(pair.client.listeners.size).to.equal(1);
		await swap.stop();
		expect(pair.client.listeners.size).to.equal(0);
	});

	it('notifies once on a matching wallet receipt and ignores a stale payment lookup', async () => {
		const { client, swap, payer, chain } = await fixture(false);
		await swap.tick();
		const payments: string[] = [];
		client.reverse.onChange(({ record }) => {
			if (record.payment?.preimageHex)
				payments.push(record.payment.preimageHex);
		});
		swap.adoptPayment({ status: 'succeeded', preimage: Buffer.alloc(32) });
		expect(swap.record().payment?.status).to.equal('pending');
		swap.adoptPayment({ status: 'succeeded' });
		expect(payments).to.be.empty;
		const { paymentHashHex, preimageHex } = swap.record();
		payer.settle(paymentHashHex, Buffer.from(preimageHex!, 'hex'));
		await waitFor(() => payments.length > 0, 'wallet receipt');
		swap.adoptPayment({ status: 'pending' });
		swap.adoptPayment({ status: 'failed' });
		expect(payments).to.deep.equal([preimageHex]);
		expect(swap.record().payment?.status).to.equal('succeeded');
		expect(swap.state).to.equal('CLAIM_BROADCAST');
		expect(chain.broadcasts.length).to.equal(1);
	});
});
