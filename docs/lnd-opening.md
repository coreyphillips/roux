# Check an incoming LND channel on regtest

A local receiver can check the opening peer's evidence against its own LND before the external payer signs. This experiment reads public keys and channel state. It has no payment, signing or broadcast action.

The experiment accepts a v1 anchor channel on Bitcoin regtest with two funding inputs, one channel output and no change. It matches the peer, direction, channel point, capacity, balance and reserve. It rebuilds the funding output from the recipient's own funding public key and the peer's proposed key. It verifies the receiver's signature on the provider commitment and checks the payment to the receiver's own anchored output. See [Beignet #2280](https://github.com/coreyphillips/beignet/issues/2280) for the provider experiment.

## Run the integration test

Use a sibling Beignet source checkout that contains `scripts/regtest-live/external-funding-lnd.ts`. Install its dependencies and build it first. The live test needs `bitcoind`, `bitcoin-cli`, `lnd` and `lncli` on PATH. The tested LND v0.21.0-beta build includes WalletKit and router RPCs.

```sh
npm ci
npm run link:beignet
ROUX_LND_OPENING_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-opening-regtest.test.ts
```

The test starts disposable processes, checks the pending channel before either wallet signs, checks it again after six confirmations and spends 1,000 sats over it. The offline test in `tests/unit/lnd-opening.test.ts` uses a captured regtest signature and public fields from the same flow.

## Use the observer

`observeLndOpening` in `roux/lnd` needs four local inputs.

- Supply your own LND endpoint, its trusted TLS certificate and a local read-only macaroon for GetInfo, PendingChannels, ListChannels and WalletKit DeriveKey. Never send these credentials to the provider.
- Supply the expected recipient, provider, funding point, channel capacity, local starting balance and maximum reserve from your reviewed session. Use lowercase compressed public keys and a display txid followed by the output index, such as `txid:0`.
- Supply the provider's unsigned funding and commitment transactions, provider funding key and the receiver's compact funding signature in lowercase hex.
- Identify the local funding and payment key indices independently. The disposable wallet uses zero for each first key. Existing nodes need their actual key locators. The observer never advances the wallet's key indices.

The result identifies the channel as pending or active and reports its observed balance and reserve. This checks the opening before spending. Later payments can change the balance. Missing, inconsistent or ambiguous evidence throws. A read can straddle activation, so repeat the read if needed.

## Trust boundary

LND's pending row alone cannot establish which script a payer is about to fund. The additional evidence lets a local receiver check the actual allocation. A remote payer who obtains all keys and responses from the provider has no independent connection to the recipient. The result cannot authorize a spend. It does not validate input ownership, miner fees, chain inclusion or recovery. No automated payment path consumes it.
