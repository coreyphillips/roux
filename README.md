# Roux

Add Bitcoin swaps to a browser or Node.js application. Roux connects to a Beignet liquidity provider, verifies the swap contract and follows the payment through settlement, claim or refund. LND and Core Lightning adapters are included.

| What your user wants | SDK | Runnable examples |
| --- | --- | --- |
| Pay with Lightning and receive on-chain bitcoin | `client.swaps.reverse` | [LND](example/README.md#lnd-lightning-to-on-chain-reverse-swap) · [Core Lightning](example/README.md#cln-lightning-to-on-chain-reverse-swap) |
| Spend on-chain bitcoin and receive Lightning | `client.swaps.submarine` | [LND](example/README.md#lnd-on-chain-to-lightning-submarine-swap) · [Core Lightning](example/README.md#cln-on-chain-to-lightning-submarine-swap) |

[Browser SDK](#browser-sdk) · [Get a quote](#get-a-swap-quote) · [Run a swap](#integrate-a-swap) · [Recover a swap](#recover-a-swap) · [Bring your own wallet](#bring-your-own-wallet) · [Use gRPC](#switching-from-boltz-client)

## Install

Install from GitHub. The npm registry name `roux` belongs to a different project.

```sh
npm install github:coreyphillips/roux
```

Use Node 22 from 22.23.4, Node 24 from 24.22.1, or Node 26.12.1 and later. Both `import` and `require` work. TypeScript projects using Beignet 0.47.0 may need `skipLibCheck: true` for its Electrum declarations.

## Browser SDK

[Try Roux Web](https://coreyphillips.github.io/roux-web/) or import `roux/browser` in a modern ESM app. The browser entry bundles Beignet's BOLT 8 transport and swap protocol with a separate crypto provider and a local Buffer implementation. It leaves the Node exports and globals unchanged. Browser peers accept `pubkey@wss://host/path` or a complete Iroh pairing URI with an HTTPS relay hint. An insecure WebSocket is limited to loopback on regtest. Iroh loads WebAssembly on first use and communicates through the specified relay. For Vite, use [this configuration](https://github.com/coreyphillips/roux-web/blob/main/web/vite.config.mjs) with `vite-plugin-wasm`.

```js
import { BrowserPeerLink, SwapClient, parseNodeUri } from 'roux/browser';

export async function getQuote(provider, network = 'mainnet') {
  const peer = parseNodeUri(provider);
  const link = new BrowserPeerLink({ network });
  const swaps = new SwapClient({ link, network, refuseEphemeralStorage: true });
  try {
    await link.connectNode(peer);
    return await swaps.quote(peer.pubkeyHex, {
      direction: 'reverse', amountSat: 100_000n
    });
  } finally {
    await swaps.stop();
    await link.close();
  }
}
```

### Swap without a connected wallet

[Roux Web](https://coreyphillips.github.io/roux-web/) defaults to external payments in both directions. The [external swap integration](https://github.com/coreyphillips/roux-web/blob/main/web/external.ts) uses a verified `EsploraChain`, a peer link and encrypted storage. No LND or CLN adapter is needed. For browser storage, use `BrowserVault.createExternal({ network, provider, passphrase })` with the provider public key, then use `openExternal` to resume or `restoreExternal(options, backup)` in an empty slot. Other networks, providers and connected wallets have distinct storage. Reuse the vault peer key and the original network and provider on recovery.

* **Lightning to Bitcoin.** Pass `externalPayment: true` and a native SegWit `destinationScript` to `swaps.reverse.create`. The first durable record is already watching for external payment. Monitor with `swap.run()`. Check the invoice and claim deadlines and save the encrypted backup before displaying `swap.record().bolt11`. The external payer may see a pending payment while the browser verifies the provider's funding, signs the claim and broadcasts it. Follow the claim state for completion.
* **Bitcoin to Lightning.** Pass `externalInvoice: true`, a fresh fixed-amount BOLT 11 `invoice` from the recipient's own wallet, and a native SegWit `refundDestinationScript` to `swaps.submarine.create`. Use `submarineOnchainFor(invoiceSat, feeQuote, 0n)` from the browser entry to solve for a deposit that covers the invoice plus the quoted fee. Set the reviewed fee ceiling for either direction. Save a backup, call `await swap.checkExternalFunding()` and request the exact deposit once, in one output to `swap.record().htlcAddress`. Use `swap.run({ fund: false })` with a chain backend that discovers outputs. Never prompt for payment again after observing a deposit.
* **Progress.** Roux waits for the required funding confirmations before publishing a reverse claim. A Beignet provider with [mempool monitoring](https://github.com/coreyphillips/beignet/pull/2245) can settle Lightning as soon as it validates that claim, before Bitcoin confirms the payout. Providers that scan on each block may take longer. Keep monitoring until `CLAIMED`. Treat a signed attempt as unpublished until you see `broadcastAt` or observe the claim on the network.
* **Lightning settlement.** While the state is `CLAIM_BROADCAST`, watch `swaps.reverse.onChange` for updates. For external payers, `record.providerSettlement` means the authenticated provider reported `SETTLED` for this swap, funding output and a published claim. Check the sending wallet for the final result. A missing report is inconclusive. For connected payers, `record.payment?.preimageHex` is a verified payment receipt. The top-level `record.preimageHex` is the locally generated secret. Keep both private.
* **Recovery.** Keep the browser open and awake. After reopening, call `swaps.reverse.resume({ run: true })` and `swaps.submarine.resume({ run: true })` and inspect both reports for errors. An external invoice cannot report pending or settled Lightning payments. A matching provider claim shows knowledge of the invoice secret. Check the receiving wallet for actual receipt. Only after the refund height, with the deposit still unspent and the user confirming there is no settled or pending payment, call `swap.refund({ allowUnknownInvoice: true })`. No automatic refund is attempted for external invoices.

See the [offline payout experiment](docs/instant-swaps.md) for the constraints on pre-signed claims and generic Lightning wallets. This is research only.

### Connect an LND wallet

For integrated payments, see the [browser wallet integration](https://github.com/coreyphillips/roux-web/blob/main/web/browserEngine.ts). Use HTTPS on a dedicated, trusted origin. Start on regtest.

1. Create `EsploraChain(url, network)` and call `verifyNetwork()`. The adapter checks transaction bytes and outpoints. You trust the selected Esplora server for chain membership and confirmation depth.
2. Create `BrowserLndWallet({ url, network, macaroonHex })` and call `connect()` to verify the network and obtain the Lightning node ID. Both APIs must permit your exact origin via CORS. Send a narrowly scoped macaroon only to your own trusted node.
3. Create or open a `BrowserVault` with a unique passphrase, network, node ID and provider public key. Use its `peerKey()` for the link and pass the vault as `storage` to `SwapClient` with the chain and wallet as `payer`, `invoiceSource` and `funder`. Omit `refuseEphemeralStorage` when passing the vault directly to `SwapClient`. Custom adapters should use the `Buffer` exported by `roux/browser`.
4. Review and back up the verified contract before payment. Keep the tab running for monitoring, claims and refunds. Save current encrypted backups with `exportBackup()`. Restore only to an empty profile with the original binding, and retire any prior writer. Web Locks only coordinate tabs in the same browser profile and origin. Stop the swap client before closing the link, wallet, chain and vault.

The vault uses PBKDF2-SHA256 and AES-256-GCM-SIV to protect persisted records. Anyone who can run code on the origin can access an unlocked session. Browser data can be evicted and a stale backup can miss a payment. Check the wallet and chain before retrying.

## Get a swap quote

Save this as **`quote.mjs`**. It requests a reverse swap quote from the maintainer's mainnet Beignet node over Iroh. You can run it without a wallet, credentials or funds.

```js
import { BeignetClient, NoisePeerLink } from 'roux';

const network = process.env.NETWORK ?? 'mainnet';
const provider = process.env.BEIGNET_PROVIDER ??
  '025501f56b72e7b999443b836ae1bff4c6fff514943d3f6677302a9189949bd99c@iroh:8ec01f040891cb3f9973a1f6139d36c24a4e42b2939186e1508848fc09f8a640?relay=https%3A%2F%2Fuse1-1.relay.n0.iroh.link.%2F';
const client = new BeignetClient({ network, link: new NoisePeerLink({ network }) });

try {
  const { pubkeyHex } = await client.connect(provider);
  const quote = await client.swaps.quote(pubkeyHex, {
    direction: 'reverse',
    amountSat: 100_000n,
    maxTotalFeeSat: 2_000n
  });
  if (!quote.accepted || !quote.withinPolicy) {
    throw new Error(quote.reason ?? 'Quote exceeds local policy');
  }
  console.log('Provider fee (sat)', quote.totalFeeSat.toString());
  console.log('Lightning invoice (msat)', quote.invoiceAmountMsat.toString());
} finally {
  await client.close();
}
```

```sh
node quote.mjs
```

For a 100,000 sat contract, this node returned the following quote. Fees can change between requests.

```text
Provider fee (sat) 300
Lightning invoice (msat) 100300000
```

To use your own node, set `BEIGNET_PROVIDER` to its full pairing URI and `NETWORK` to its Bitcoin network. Change `direction` to `'submarine'` for an on-chain to Lightning quote. To discover the supported range, omit `amountSat` and read `quote.minSwapSat` and `quote.maxSwapSat`.

<details>
<summary>Use the same node over Tor</summary>

A Tor-enabled LND or Core Lightning node can dial this onion address through its own peer connection.

```sh
export BEIGNET_PROVIDER='025501f56b72e7b999443b836ae1bff4c6fff514943d3f6677302a9189949bd99c@ulyeemszaigzrvpjcjcby4ehibrvsuqi5sq4dmmew2urk2nse5f7spid.onion:9102'
```

To run the standalone quote through a local Tor SOCKS5 proxy, use Beignet's socket factory when constructing the client in `quote.mjs`. Install `beignet@0.47.0` as a direct dependency if you import this helper.

```js
import { transport } from 'beignet/lightning';

const link = new NoisePeerLink({
  network,
  createSocket: transport.socks5SocketFactory({ host: '127.0.0.1', port: 9050 })
});
const client = new BeignetClient({ network, link });
```

</details>

## Integrate a swap

The next example moves funds on **regtest**. Use a regtest Beignet provider, a Lightning node and Bitcoin Core on the same chain. A reverse swap needs a route from your node to the provider. A submarine swap needs a route back to your node and spendable coins in your wallet. On regtest, mine blocks as the swap progresses.

On the provider, enable `BEIGNET_SWAPS=true`. For submarine swaps, also enable `BEIGNET_SWAP_SUBMARINE=true`.

### 1. Connect your wallet

Save this as **`client.mjs`**. Set `LND_MACAROON` to your hex macaroon, `LND_CA` to the path of your LND TLS certificate, and `BITCOIN_RPC_USER` and `BITCOIN_RPC_PASS` to your regtest RPC credentials. The sample uses LND REST on port 8080 and Bitcoin Core RPC on 18443.

```js
import { readFileSync } from 'node:fs';
import { BitcoinCoreChain, FileStorage } from 'roux';
import { createLndClient } from 'roux/lnd';

const network = 'regtest';
const chain = new BitcoinCoreChain({
  host: '127.0.0.1', port: 18443,
  user: process.env.BITCOIN_RPC_USER, pass: process.env.BITCOIN_RPC_PASS
});

export const client = createLndClient({
  network, chain,
  host: '127.0.0.1', port: 8080,
  macaroonHex: process.env.LND_MACAROON,
  ca: readFileSync(process.env.LND_CA),
  storage: new FileStorage('./regtest-lnd-swaps.json')
});
```

<details>
<summary>Core Lightning setup</summary>

Run `npm install ws` for clnrest notifications. In `client.mjs`, replace the LND import and factory call with the following. Keep the same `network`, `chain` and file imports. Set `CLN_RUNE` to a rune with the permissions for your swap direction and `CLN_CA` to the clnrest CA certificate path. [Reverse swap permissions](example/README.md#cln-lightning-to-on-chain-reverse-swap) · [Submarine swap permissions](example/README.md#cln-on-chain-to-lightning-submarine-swap)

```js
import { createClnClient } from 'roux/cln';

export const client = createClnClient({
  network, chain,
  host: '127.0.0.1', port: 3010,
  rune: process.env.CLN_RUNE,
  ca: readFileSync(process.env.CLN_CA),
  storage: new FileStorage('./regtest-cln-swaps.json')
});
```

</details>

### 2. Choose a direction and run it

Save this as **`swap.mjs`**. Set `REGTEST_PROVIDER` to **your regtest provider's** `pubkey@host:port`. For an Iroh pairing URI, add the link shown below to your wallet client first.

```js
import { client } from './client.mjs';

const direction = process.argv[2];
if (direction !== 'reverse' && direction !== 'submarine') {
  throw new Error('Choose reverse or submarine');
}

try {
  const { pubkeyHex } = await client.connect(process.env.REGTEST_PROVIDER);
  const swaps = client.swaps[direction];
  const terms = { amountSat: 100_000n, maxTotalFeeSat: 2_000n };
  swaps.onChange(({ swapIdHex, to }) => console.log(swapIdHex, to));

  const swap = await swaps.create(pubkeyHex, terms);
  console.log('Created', swap.swapIdHex);
  const result = await swap.run();
  console.log('Outcome', result.state);
} finally {
  await client.close();
}
```

Run **one** command for the direction you want. Each invocation creates a new swap.

| Command | What happens |
| --- | --- |
| `node swap.mjs reverse` | LND or CLN pays a hold invoice. Roux verifies the provider's funding on chain, waits for confirmations, then claims to your wallet. A confirmed claim ends in `CLAIMED`. |
| `node swap.mjs submarine` | Your wallet funds the verified contract and the provider pays your node's invoice. `SETTLED` means Roux observed settlement. `REFUNDED` means the on-chain refund confirmed. |

**When funds move.** `quote()` gives an estimate. `create()` verifies the offered terms against your ceiling and persists the recovery record. `run()` starts payment or funding and follows the swap. To add a confirmation screen, show the verified `invoiceAmountMsat` and `totalFeeSat` from `swap.record()` and wait for approval before calling `run()`.

**What your user pays.** In both directions, `amountSat` is the on-chain contract output and `maxTotalFeeSat` caps the provider fee.

- **Reverse.** Your node pays the contract amount plus the provider fee on Lightning. Budget for routing fees. The claim transaction deducts its miner fee from the on-chain amount your user receives.
- **Submarine.** Your wallet pays the miner fee to fund the contract. Roux mints a Lightning invoice for the contract amount less the quoted fee and a configurable allowance (`submarineFeeSlackSat`, 100 sat by default). The allowance counts toward the provider fee cap. A refund also incurs a miner fee. [Policy defaults and units](src/swaps/types.ts)

### Pair with Beignet Umbrel over Iroh

Pass a standalone `link` to either wallet factory to use the same pairing URI that Chicory reads from Umbrel. The link carries swap messages over Iroh and authenticates the provider's Lightning key using BOLT 8. LND or CLN still handles payments and wallet operations.

In `client.mjs`, define the link before the factory call and pass `link` alongside `network` and `chain`. Set `ROUX_PEER_KEY` to a dedicated 32-byte secp256k1 private key in hex from your keystore. Keep that key across restarts so the provider recognizes the owner of the swap.

```js
import { NoisePeerLink } from 'roux';

const link = new NoisePeerLink({
  network,
  privateKey: Buffer.from(process.env.ROUX_PEER_KEY, 'hex')
});
```

Use the provider's full URI, including its relay hint. Discovery defaults off. A direct Iroh connection can expose your IP to the peer. Hosts with their own Iroh implementation can supply `iroh: { factory }`. [Peer link options](src/link/noise-link.ts)

## Recover a swap

Keep one ledger per wallet and network, run one swap writer per ledger, and back it up with your keys. Make an independent copy of the ledger. Hard links (`ln` or `cp -l`) and symbolic links can prevent saves during an active swap. `FileStorage` serializes individual writes using Node’s built-in SQLite and an empty `<ledger>.roux-lock` file. Leave that file in place. By default the ledger contains private claim or refund keys and may contain preimages. Log swap IDs and states, and keep full records private.

<details>
<summary>Keep swap recovery keys in your wallet or a separate seed file</summary>

Pass `secrets` to `createLndClient` or `createClnClient`, or `swaps.secrets` to `BeignetClient`. New records store a derivation reference. Your wallet can implement `ISwapSecretProvider`, or you can use `FileSecretProvider` with a dedicated seed. Provision the seed once when setting up the wallet.

```js
import { FileSecretProvider } from 'roux';

FileSecretProvider.create('./regtest-lnd-swap.seed');
```

On each startup, pass `secrets: new FileSecretProvider('./regtest-lnd-swap.seed')` in your client options. Back up **both the original seed and the ledger**. Restore both before resuming swaps. A replacement seed cannot sign for existing contracts. The seed file is created with mode 0600 on POSIX systems. On Windows, restrict access with the file's ACL.

Existing swaps keep using their original keys. Once a ledger contains seed-backed records, keep all readers and writers on a version of Roux that supports them. Protect the ledger as well as the seed. It can contain earlier keys, invoices and signed claims that reveal the preimage after broadcast. [Secret provider interface](src/swaps/types.ts)

If someone else will pay a reverse swap invoice, call `await swap.expectExternalPayment()` before showing them the invoice. Roux checks that your wallet can claim the funds.

</details>

On application restart, restore the same wallet, storage, peer identity and network. Reconnect to the provider and call `resume()` before creating another swap. The following runs inside your long-lived application. With `run: true`, recovery starts background work for swaps it can continue and returns a report.

```js
const reverse = await client.swaps.reverse.resume({ run: true });
const submarine = await client.swaps.submarine.resume({ run: true });

for (const { swapIdHex, error } of [...reverse.errors, ...submarine.errors]) {
  console.error('Recovery needs attention', swapIdHex, error);
}
```

| Recovery result | What your application should do |
| --- | --- |
| `reverse.needsPayment` | Ask the user to authorize payment on the existing swap. |
| `submarine.needsFunding` | Ask the user to authorize funding on the existing swap. |
| `submarine.fundingUnknown` | Check the wallet for a transaction paying the contract. If found, call `attachFunding(txid, vout)` on that swap and continue with `run({ fund: false })`. Sending again could pay twice. |
| `errors` | Surface the per-swap error and retry reconciliation once its cause is resolved. |

Keep the client running while claims or refunds need attention. At shutdown, `await client.close()` parks local work. Payments handed to the node and transactions already broadcast can still complete while the application is offline.

## Bring your own wallet

Compose a `BeignetClient` with your own peer link, durable storage and swap adapters. Use `BitcoinCoreChain`, wrap a Beignet chain backend with `ElectrumChain`, or implement `ISwapChain`. [Public swap interfaces](src/swaps/types.ts) · [Peer link interface](src/link/types.ts)

| Your integration | Supply |
| --- | --- |
| Pay Lightning for a reverse swap | `swaps.payer` to pay and track an invoice, a chain backend, and a native SegWit destination for the claim. |
| Receive Lightning for a submarine swap | `swaps.invoiceSource` to look up your node's invoices, including held HTLCs. Implement `createInvoice` or pass an open BOLT 11 invoice from that node. Supply a native SegWit refund destination. |
| Fund from an external wallet | Send the exact `onchainAmountSat` from `swap.record()` to its `htlcAddress` in one output. Once visible to the chain backend, call `attachFunding(txid, vout)` and `run({ fund: false })`. Implement `swaps.funder` to automate the send. |

For quicker reverse swap updates, an optional `ISwapChain.watchOutput` can wake the monitor on script changes. `ElectrumChain` uses this when the backend provides `watchScriptHash`. Roux rechecks the chain on every notification and continues polling even if the subscription fails.

Pass the adapters as `new BeignetClient({ network, link, storage, swaps: { chain, payer, invoiceSource, funder } })`. Include only those needed for your direction. Roux verifies the on-chain amount, script and confirmations before a reverse claim. Automatic submarine refunds wait for the refund height and a known invoice state with no settlement or held HTLCs. [Reverse swap lifecycle](src/swaps/reverse.ts) · [Submarine swap lifecycle](src/swaps/submarine.ts)

## Switching from boltz-client

Applications using `boltzcli` or `boltzrpc.Boltz` can run BTC reverse and submarine swaps through **`roux-boltzd`**. It serves the boltz-client v2.12.5 gRPC schema. SDK amounts above refer to the on-chain contract. gRPC `CreateSwap.amount` and `CreateReverseSwap.amount` refer to the Lightning invoice. Boltz REST clients use a different protocol.

1. Let the original `boltzd` finish its pending swaps, then stop it.
2. Keep the existing `boltz.toml`, TLS files and macaroons. Add your Beignet provider, Bitcoin Core credentials, and the REST connection for your Lightning node. The example below uses LND on mainnet.
3. Start `npm exec -- roux-boltzd` in the application where you installed Roux. The default gRPC endpoint is `127.0.0.1:9002`. Run `npm exec -- roux-boltzd --help` for flags.

```toml
[Roux]
provider = "<provider-pubkey>@<host>:<port>"

[Roux.LND]
restPort = 8080

[Roux.Bitcoind]
cookie = "~/.bitcoin/.cookie"
```

For CLN, configure `[Roux.CLN]` with its host, clnrest port and rune. For Iroh, set `provider` to the full pairing URI. The daemon keeps its peer identity in the swap store. Supported operations include quoting, creation, status streaming, listing and refunds. Wallet management, Liquid, chain swaps and autoswap return `UNIMPLEMENTED`. [Configuration options](src/boltz/config.ts) · [Supported RPCs](src/boltz/server.ts) · [gRPC schema](proto/boltzrpc.proto)

## Other liquidity services

| Goal | How to integrate |
| --- | --- |
| Receive Lightning with just-in-time inbound liquidity | Use `client.jit.authorize()` and put the returned route hint and final CLTV in your invoice. Use the receiving node's peer identity. LND needs zero-conf support and a channel acceptor for the trusted provider. [LND example](example/README.md#lnd-receive-with-jit-liquidity) · [rust-lightning bridge](example/ldk-bridge/README.md) |
| Pay a Beignet direct-funding request | Pass the receiver's BIP 21 request containing `bgnq` to `client.directFunding.pay()`. A confirmed P2WPKH or key-path P2TR coin funds the receiver's channel. Keep the payment ledger and reconcile after signing. [LND example](example/README.md#lnd-pay-a-beignet-direct-funding-request) · [CLN example](example/cln-pay-request.ts) |

For JIT on LND and CLN, the sender pays the channel opening fee through the invoice's route hint. For direct funding, the node wallet signs the coin's ownership proof and funding witness. A rust-lightning host can integrate its own signer and reservation logic. [Wallet integration example](example/README.md#ldkbdk-pay-from-exported-test-coins)

## Development

From a Roux checkout, run `npm ci` to install dependencies and build. To test the packaged library in another app, run `npm pack` and install the resulting tarball there.

Tests use Beignet source fixtures. Build a separate checkout of [Beignet with mempool notifications](https://github.com/coreyphillips/beignet/commit/071c1f43e4b31c6be8138b44866ebcb65090c7b0) in `../beignet`, then run `npm run link:beignet` in Roux. The published 0.47.0 client speaks the same status protocol. The provider needs the watcher and a chain backend that sends notifications for settlement between blocks.

```sh
npm run tsc:check:tests
npm run test:mempool
npm run test:browser
npm test -- --grep '\(docker\)' --invert
```

The isolated tests exercise both provider engines and peer transports. The live suites use Beignet's regtest Docker nodes, open channels, broadcast transactions and mine blocks. Run them sequentially on a dedicated stack with `REQUIRE_SWAP_LIVE=1 npm run test:swap:live`. [Wire tests](tests/wire) · [Runnable examples](example/README.md) · [MIT license](LICENSE)

### Check an incoming channel on regtest

The [LND opening experiment](docs/lnd-opening.md) separates read-only observation from an explicit regtest spend using a local Core wallet and stock LND with WalletKit. All self-funding processes must [share one ledger](docs/lnd-opening.md#coordinate-attempts-from-the-same-wallet).
