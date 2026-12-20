# Fund your own stock LND channel on regtest

Use a separate Bitcoin Core wallet and LND under the same owner's control. Beignet opens a v1 anchor channel and signs its own Bitcoin input first. Roux checks the opening against both local nodes. The owner can publish the transaction without sending a signature to the provider.

This is an opt-in regtest experiment. It needs two confirmed P2WPKH coins and one channel output with no change. It has no service fee. The provider and owner exchange test data in the same process. There is no live order service.

## Reproduce both outcomes

Use sibling checkouts of [Beignet #2281](https://github.com/coreyphillips/beignet/pull/2281) and [Roux #10](https://github.com/coreyphillips/roux/pull/10). Build Beignet first. Put `bitcoind`, `bitcoin-cli`, `lnd` and `lncli` on PATH. The test ran with Bitcoin Core 30.99 and stock LND v0.21.0-beta built with WalletKit and router RPCs. Run these commands in Roux.

```sh
npm ci
npm run link:beignet
ROUX_LND_OPENING_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-opening-regtest.test.ts
```

The test uses disposable wallets, nodes and a local ledger. The payer selects 101,000 sats including a 1,000 sat miner fee. The provider contributes 50,000 sats. The sole output funds a 150,000 sat channel. The starting balance is 100,000 sats with a 1,500 sat reserve.

| Case | What to check |
| --- | --- |
| Provider stays online | After six confirmations the channel is active and LND pays a 1,000 sat invoice. |
| Provider stops after signing its input | LND restarts with the opening pending. Roux checks the saved opening, signs and broadcasts. Core accepts the transaction but the test drops the reply. A fresh ledger reader finds the matching output without signing again. LND force-closes the confirmed channel, waits for maturity and sweeps to its own wallet. |

The second case recovered 99,816 sats after a 184 sat sweep fee in the test environment. Future fees can differ. The close and sweep are additional recovery transactions. Only the opening takes one Bitcoin transaction.

## What the owner verifies

The `roux/lnd` entry point separates observation, an explicit regtest spend and a read-only status lookup.

1. Pin your own LND TLS certificate and use a local read-only macaroon for GetInfo, PendingChannels, ListChannels and [WalletKit DeriveKey](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnrpc/walletrpc/walletkit.proto). Keep both nodes' credentials on the owner's device. The provider supplies only `evidence` and `providerSignedHex`.
2. Approve the two identities, channel point, payer coin, capacity, starting balance, reserve ceiling, miner fee ceiling and expiry locally. Use lowercase compressed public keys, display outpoints such as `txid:0`, integer sats, Unix milliseconds and a fresh random 32-byte request ID in lowercase hex. Never construct approval by copying a provider response.
3. Use `observeLndOpening` to check the pending or initial active balance. A pending row alone omits the funding script. The observer reconstructs that script from the two funding keys, verifies LND's signature on the provider commitment and matches the anchored payout to LND's own payment key. An observation alone cannot trigger a payment.
4. Supply exact local indices to the observer or a bounded search such as `{ start: { funding: 0, payment: 0 }, count: 4 }`. Roux searches each family separately and derives at most 64 candidates per family. It never advances key indices. A used wallet needs local hints that cover its actual keys. The offline test advances each family by a different amount during setup.
5. Only `fundLndRegtestChannel` initiates a spend. Use a trusted, wallet-scoped Core RPC connection and single-writer durable storage. The function requires a pending opening at the same chain tip. It checks [both unspent outputs](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxout/), wallet ownership, provider contribution, miner fee and provider signature. It records the request and coin, [locks the payer coin](https://bitcoincore.org/en/doc/30.0.0/rpc/wallet/lockunspent/), then reads both inputs again. The local wallet signs last. Roux verifies both SIGHASH_ALL witnesses, stores the signed bytes and runs [testmempoolaccept](https://bitcoincore.org/en/doc/30.0.0/rpc/rawtransactions/testmempoolaccept/) before local broadcast.

## Interrupted attempts

Keep the ledger private. A signed record can contain a publishable transaction. Preserve the original request ID, wallet and ledger across restarts. After any uncertain result use `getLndRegtestFundingStatus(core, storage, requestId)`. It returns the last recorded step and Core's current view of the exact unspent output. It never unlocks, signs or rebroadcasts.

| Last step | What it means |
| --- | --- |
| `reserved` | The local attempt began. The wallet may have locked the coin or signed. |
| `signed` | The signed transaction was saved. Publication may already have succeeded. |
| `submitted` | Core returned the expected txid. Confirmation and activation are separate. |

An output can be `mempool`, `confirmed` or `unknown`. A missing output can also mean a conflict, reorg or closed channel. Never infer permission to retry or unlock from absence. The helper refuses reuse of the request or coin. A failed attempt can leave a persistent wallet lock. This experiment has no automatic cancellation or lock release.

## Remaining limits

The experiment relies on trusted local nodes and an intact LND database. A clean restart exercises persistence for this case. It cannot guarantee an active link, eventual confirmation or recovery after data loss. LND can [stop waiting for a remote opening](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3291-L3352). An approval deadline cannot invalidate a signed Bitcoin transaction. Delayed confirmation past that timeout, conflicts, reorgs and crash-safe cancellation need separate tests before any live use. A third-party payer with only a node URI still lacks the owner's authenticated local view.
