# Fund your own stock LND channel on regtest

Use a separate Bitcoin Core wallet and LND under the same owner's control. Beignet opens a v1 anchor channel and signs its own Bitcoin input first. Roux checks the opening against both local nodes. The owner can publish the transaction without sending a signature to the provider.

This is an opt-in regtest experiment. It needs two confirmed P2WPKH coins and one channel output with no change. It has no service fee. The provider and owner exchange test data in the same process. There is no live order service.

## Reproduce the four cases

Use sibling checkouts of [Beignet #2281](https://github.com/coreyphillips/beignet/pull/2281) and [Roux #10](https://github.com/coreyphillips/roux/pull/10). Build Beignet first. Put `bitcoind`, `bitcoin-cli`, `lnd` and `lncli` on PATH. The test ran with Bitcoin Core 30.99 and stock LND v0.21.0-beta built with WalletKit and router RPCs. Set `LND_SOURCE` to the absolute path of a trusted, unmodified LND v0.21.0-beta Go source tree with its module dependencies available. Run these commands in Roux. The live tests build a local backup reader against that tree. The unit tests need no Go toolchain.

```sh
npm ci
npm run link:beignet
tools_dir="$(mktemp -d)"
reader="$PWD/tests/wire/lnd-scb/main.go"
(cd "$LND_SOURCE" && go build -mod=readonly -o "$tools_dir/read-regtest-scb" "$reader")
export PATH="$tools_dir:$PATH"
ROUX_LND_OPENING_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-opening-regtest.test.ts
ROUX_LND_DELAY_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-delayed-regtest.test.ts
```

Allow several minutes for each delayed case. The tests use disposable wallets, nodes and a local ledger. The payer selects 101,000 sats including a 1,000 sat miner fee. The provider contributes 50,000 sats. The sole output funds a 150,000 sat channel. The starting balance is 100,000 sats with a 1,500 sat reserve.

| Case | What to check |
| --- | --- |
| Provider stays online | After six confirmations the channel is active and LND pays a 1,000 sat invoice. |
| Provider stops after signing its input | LND restarts with the opening pending. Roux checks the saved opening, signs and broadcasts. Core accepts the transaction but the test drops the reply. A fresh ledger reader finds the matching output without signing again. LND force-closes the confirmed channel, waits for maturity and sweeps to its own wallet. |
| Funding waits 2,009 blocks | The provider stays offline. The miner includes the transaction with seven blocks left on LND's clock. Six confirmations arrive in time for LND to close and sweep normally. |
| Funding waits 2,016 blocks | LND cancels while the funding transaction is in the mempool. After restart and six late confirmations, LND reports `channel not found` on force-close. The isolated recovery test uses the saved opening to return 99,500 sats to LND after a fixed 500 sat sweep fee. |

The two native force-close cases each recovered 99,816 sats after a 184 sat sweep fee in the test environment. Future fees can differ. The close and sweep are additional recovery transactions. Only the opening takes one Bitcoin transaction.

## What the owner verifies

The `roux/lnd` entry point separates observation, an explicit regtest spend and a read-only status lookup.

1. Pin your own LND TLS certificate and use a local read-only macaroon for GetInfo, PendingChannels, ListChannels, ClosedChannels, ExportChannelBackup and [WalletKit DeriveKey](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnrpc/walletrpc/walletkit.proto). Keep both nodes' credentials on the owner's device. The provider supplies `evidence`, `providerSignedHex` and `receiverCommitmentPoint`. The last field relays LND’s public first per-commitment point from the opening exchange.
2. Approve the two identities, channel point, payer coin, capacity, starting balance, reserve ceiling, miner fee ceiling and expiry locally. Use lowercase compressed public keys, display outpoints such as `txid:0`, integer sats, Unix milliseconds and a fresh random 32-byte request ID in lowercase hex. Never construct approval by copying a provider response.
3. Use `observeLndOpening` to check the pending or initial active balance. A pending row alone omits the funding script. The observer reconstructs that script from the two funding keys, verifies LND's signature on the provider commitment and matches the anchored payout to LND's own payment key. An observation alone cannot trigger a payment.
4. Supply exact local indices to the observer or a bounded search such as `{ start: { funding: 0, payment: 0 }, count: 4 }`. Roux searches each family separately and derives at most 64 candidates per family. It never advances key indices. A used wallet needs local hints that cover its actual keys. The offline test advances each family by a different amount during setup.
5. Only `fundLndRegtestChannel` initiates a spend. Use a trusted, wallet-scoped Core RPC connection and single-writer durable storage. The function requires a pending opening at the same chain tip. It checks [both unspent outputs](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxout/), wallet ownership, provider contribution, miner fee and provider signature. Before signing it verifies and stores the recovery data described below. It records the request and coin, [locks the payer coin](https://bitcoincore.org/en/doc/30.0.0/rpc/wallet/lockunspent/), then reads both inputs again. The local wallet signs last. Roux verifies both SIGHASH_ALL witnesses, stores the signed bytes and runs [testmempoolaccept](https://bitcoincore.org/en/doc/30.0.0/rpc/rawtransactions/testmempoolaccept/) before local broadcast.

## Save a verified opening before signing

Supply a trusted local `readBackup` callback for `fundLndRegtestChannel`. Roux exports the encrypted single-channel backup from the owner's pending LND channel. The test reader passes that backup and a locally derived public key on stdin to [LND's own backup parser](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/chanbackup/single.go). It uses `chanbackup.Single.UnpackFromReader` and requires a regtest incoming anchor channel with close data. Keep the backup, reader inputs and decoded fields private. Never use a reader or decoded fields supplied by the provider.

Roux checks the funding outpoint, peer, capacity and locally derived funding and delay keys. It verifies the provider's signature on the receiver's commitment, reconstructs the delayed `to_local` script using the relayed point and checks the exact payout. The ledger stores the encrypted backup, point, expiry height and negotiated depth. Roux reads the record back before requesting a signature.

The local test policy requires **more than 144 blocks plus the negotiated depth** remaining. Roux rechecks the countdown against the same chain tip before signing and again before publication. This margin gives time for monitoring. It cannot guarantee inclusion or make signed transaction bytes expire.

## Interrupted attempts

Keep the ledger private. A signed record can contain a publishable transaction. Preserve the original request ID, wallet and ledger across restarts. After any uncertain result use `getLndRegtestFundingStatus(core, storage, requestId)`. It returns the last recorded step and Core's current view of the exact unspent output. It never unlocks, signs or rebroadcasts.

| Last step | What it means |
| --- | --- |
| `reserved` | The local attempt began. The wallet may have locked the coin or signed. |
| `signed` | The signed transaction was saved. Publication may already have succeeded. |
| `submitted` | Core returned the expected txid. Confirmation and activation are separate. |

An output can be `mempool`, `confirmed` or `unknown`. A missing output can also mean a conflict, reorg or closed channel. Never infer permission to retry or unlock from absence. The helper refuses reuse of the request or coin. A failed attempt can leave a persistent wallet lock. This experiment has no automatic cancellation or lock release.

## Monitor delayed funding

`getLndRegtestRecoveryStatus(core, lnd, storage, requestId)` returns a read-only snapshot with the block height, tip hash, expected expiry height, confirmations and one of the following states. It requires a saved recovery record and a common regtest chain tip. A changed tip during review can cause the lookup to fail.

| State | Meaning |
| --- | --- |
| `waiting` | LND still has the pending channel and the countdown matches the ledger. |
| `expiry-near` | The pending channel is inside the monitoring margin. |
| `open` | LND lists the channel and the funding output is confirmed. The peer can still be offline. |
| `canceled-unconfirmed` | LND has canceled the opening and Core still sees the unconfirmed output. |
| `confirmed-after-cancellation` | LND reports the matching `FUNDING_CANCELED` record with zero channel ID, expected peer, capacity and balance. Neither the open nor pending list contains this point. First inclusion was strictly after the saved deadline and depth is at least six blocks or the negotiated depth, whichever is larger. |
| `unresolved` | Evidence is missing or inconsistent, the output has been spent, or the late confirmation is ambiguous or too shallow. |

**No status authorizes a signature, retry, unlock or close.** An opening can be canceled while the original transaction remains valid.

## How the late recovery test works

The disposable miner holds the signed transaction in its mempool for the full [LND timeout](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3291-L3352). The test saves the exact cancellation block and outpoint while unconfirmed, restarts LND and only then permits inclusion. It checks that the cancellation block remains on the same chain. A mismatched block hash must stop the test before either signature.

Only the test harness has access to WalletKit signing. It checks the saved commitment again, prepares the sweep first and asks stock LND to sign the two PSBTs. No private keys leave LND. Core rejects a premature sweep. After the 144-block relative delay the harness confirms the exact payout in LND. The provider has been offline since before the payer signed.

**Never broadcast a historical commitment for a channel that could have activated or updated.** An old commitment may be [revoked](https://github.com/lightning/bolts/blob/master/03-transactions.md#to_local-output), allowing the peer to take the delayed output. This fixture controls the entire history of a never-active channel. A backup and a status snapshot alone cannot establish that history.

## Remaining limits

Regtest only. The experiment relies on trusted local nodes, an intact LND database and a single ledger writer. It cannot guarantee an active link, eventual confirmation or recovery after data loss. Real reorgs, conflicts, missed cancellation events, delayed publication and crash-safe cancellation need separate tests. A third-party payer with only a node URI still lacks the owner's authenticated local view.
