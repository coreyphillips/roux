import { expect } from 'chai';
import { crypto, message, swaps, transport } from 'beignet/lightning';
import { createNodeIrohEndpoint } from 'beignet/lightning/iroh-node';
import { BeignetClient, NoisePeerLink } from '../../src';
import { waitFor } from '../helpers';

describe('swap quotes over native Iroh', function () {
	this.timeout(20_000);

	before(function () {
		try {
			require('@number0/iroh/index.js');
		} catch {
			this.skip();
		}
	});

	it('loads the default Node endpoint and requires a route with discovery off', async function () {
		const client = new BeignetClient({
			network: 'regtest',
			link: new NoisePeerLink({ network: 'regtest', iroh: { relays: [] } })
		});
		try {
			const peer = crypto.getPublicKey(Buffer.alloc(32, 1)).toString('hex');
			const uri = peer + '@iroh:' + '22'.repeat(32);
			const result = await client
				.connect(uri)
				.catch((err: Error) => err.message);
			expect(result).to.contain('requires a relay URL');
		} finally {
			await client.close();
		}
	});

	it('authenticates the Lightning key and exchanges a quote over QUIC', async function () {
		const providerKey = Buffer.alloc(32, 1);
		const provider = crypto.getPublicKey(providerKey).toString('hex');
		const remote = await createNodeIrohEndpoint({
			secretKey: Buffer.alloc(32, 2),
			relays: [],
			discovery: false
		});
		const manager = new transport.PeerManager({
			localPrivateKey: providerKey,
			autoReconnect: false,
			iroh: {
				secretKey: Buffer.alloc(32, 2),
				factory: async (): Promise<transport.IIrohEndpoint> => remote
			}
		});
		manager.on('message', (peer: string, type: number, bytes: Buffer) => {
			if (type !== message.BEIGNET_CUSTOM_MESSAGE_TYPE) return;
			const frame = message.decodeCustomMessage(bytes);
			if (frame.subtype !== message.BeignetCustomSubtype.SWAP_QUOTE_REQUEST)
				return;
			const req = swaps.decodeSwapQuoteRequest(frame.payload);
			const reply = swaps.encodeSwapQuote({
				requestId: req.requestId,
				direction: req.direction,
				accepted: true,
				reason: swaps.SwapRefusalReason.NONE,
				flatFeeSat: 10n,
				feePpm: 0,
				minSwapSat: 1000n,
				maxSwapSat: 1_000_000n,
				refundDeltaBlocks: 144,
				fundingConfirmations: 1,
				invoiceExpirySeconds: 600,
				currentHeight: 500,
				totalFeeSat: 10n,
				minerFeeSat: 0n,
				invoiceAmountMsat: (req.amountSat + 10n) * 1000n
			});
			manager.sendToPeer(
				peer,
				type,
				message.encodeCustomMessage(
					message.BeignetCustomSubtype.SWAP_QUOTE,
					reply
				)
			);
		});
		const client = new BeignetClient({
			network: 'regtest',
			link: new NoisePeerLink({
				network: 'regtest',
				iroh: {
					relays: [],
					factory: async (options): Promise<transport.IIrohEndpoint> => {
						expect(options.discovery).to.equal(false);
						const local = await createNodeIrohEndpoint(options);
						const connect = local.connect.bind(local);
						// Supply the local test address in place of a public relay.
						local.connect = (
							address,
							timeout
						): Promise<transport.IDuplexTransport> =>
							connect(
								{
									...address,
									directAddresses: remote.address().directAddresses
								},
								timeout
							);
						return local;
					}
				}
			})
		});
		try {
			await manager.listenIroh();
			await waitFor(
				() => !!remote.address().directAddresses?.length,
				'local Iroh addresses'
			);
			const address = 'iroh:' + remote.address().endpointId;
			const wrongKey = crypto.getPublicKey(Buffer.alloc(32, 3)).toString('hex');
			const wrong = await client
				.connect(`${wrongKey}@${address}`)
				.catch((err: Error) => err);
			expect(wrong).to.be.instanceOf(Error);
			await client.connect(`${provider}@${address}`);
			const quote = await client.swaps.quote(provider, {
				direction: 'reverse',
				amountSat: 100_000n
			});
			expect(quote.accepted).to.equal(true);
			expect(quote.invoiceAmountMsat).to.equal(100_010_000n);
			expect(manager.listPeers()[0].transport).to.equal('iroh');
		} finally {
			await client.close();
			manager.destroy();
			await remote.close();
		}
	});
});
