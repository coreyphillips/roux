# Fund your own stock LND channel on regtest

Use a separate Bitcoin Core wallet and LND under the same owner's control. Beignet opens a v1 anchor channel and signs its own Bitcoin input first. Roux checks the opening against both local nodes. The owner can publish the transaction without sending a signature to the provider.

This is an opt-in regtest experiment. It needs two confirmed P2WPKH coins and one channel output with no change. It has no service fee. The provider and owner exchange test data locally. The crash tests run the owner in a separate process. There is no live order service.

## Reproduce the 17 regtest cases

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
ROUX_LND_CONFLICT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-conflict-regtest.test.ts
ROUX_LND_CRASH_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-crash-regtest.test.ts
```

Use a POSIX host with a local filesystem that supports syncing files and directories. Allow several minutes for each delayed case. The first three suites cover seven cases. The last suite covers ten owner interruptions described below. The tests use disposable wallets, nodes and a local ledger. The payer selects 101,000 sats including a 1,000 sat miner fee. The provider contributes 50,000 sats. The sole output funds a 150,000 sat channel. The starting balance is 100,000 sats with a 1,500 sat reserve.

| Case | What to check |
| --- | --- |
| Provider stays online | After six confirmations the channel is active and LND pays a 1,000 sat invoice. |
| Provider stops after signing its input | LND restarts with the opening pending. Roux checks the saved opening, signs and broadcasts. Core accepts the transaction but the test drops the reply. A fresh ledger reader finds the matching output without signing again. LND force-closes the confirmed channel, waits for maturity and sweeps to its own wallet. |
| Funding waits 2,009 blocks | The provider stays offline. The miner includes the transaction with seven blocks left on LND's clock. Six confirmations arrive in time for LND to close and sweep normally. |
| Funding waits 2,016 blocks | LND cancels while the funding transaction is in the mempool. After restart and six late confirmations, LND reports `channel not found` on force-close. The isolated recovery test uses the saved opening to return 99,500 sats to LND after a fixed 500 sat sweep fee. |
| Cancellation block replaced | The same funding transaction confirms at the same height on a different branch. The old checkpoint reports `reorged` and the test refuses both recovery signatures. |
| Payer input spent elsewhere | The monitor identifies the conflicting transaction in a block and then in the mempool after disconnection. The original funding transaction can still confirm. |
| Provider input spent elsewhere | The same checks identify the provider's input. The payer's coin remains unspent on the conflicting branch. Roux refuses a second payment in both cases. |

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

## Recover after the app closes

Keep the original ledger private. It can contain a publishable transaction and the encrypted channel backup. Keep the original wallet and LND database. A fresh app process can discover the request IDs and compare the last saved step with current observations.

```ts
import { FileStorage } from 'roux/storage';
import {
  listLndRegtestFundingAttempts,
  getLndRegtestFundingStatus,
  getLndRegtestRecoveryStatus
} from 'roux/lnd';

const ledger = new FileStorage(existingWalletPath);
for (const { requestId } of listLndRegtestFundingAttempts(ledger)) {
  const funding = await getLndRegtestFundingStatus(core, ledger, requestId);
  const recovery = await getLndRegtestRecoveryStatus(core, lnd, ledger, requestId);
  // Show the last step, current output and channel status independently.
  showReview(funding.lastStep, funding.output, recovery.state);
}
```

The caller supplies the existing path, local RPC connections and review UI. These lookups never sign, broadcast, unlock or change storage. The index covers new attempts. For older unindexed records, keep the original request ID and query it directly. An empty list cannot prove a payment was never attempted.

| Last step | What a restart can establish |
| --- | --- |
| `reserved` | The request, selected coin, terms, expiry and backup were saved together. Core may have locked the coin. |
| `signing` | The app prepared to call the wallet. It can die after the wallet signs but before saving the returned bytes. |
| `signed` | The verified signed bytes are on disk. Older ledgers used this step for an unknown broadcast result too. |
| `publishing` | The app prepared to broadcast. Core may already have accepted the transaction even if no reply reached the app. |
| `submitted` | Core returned the expected txid. Confirmation and activation remain separate. |

An output can be `mempool`, `confirmed` or `unknown`. A missing output can also mean a conflict, reorg or closed channel. Never infer permission to retry or unlock from absence. The helper refuses reuse of the request or coin. A failed attempt can leave a persistent wallet lock. This experiment has no automatic cancellation, lock release, replay or replacement payment.

### Storage contract

Use one writer per ledger file, including any other code sharing the file. The self-funding writer requires `commitWalletData(changes)`. A custom store must check each expected old value, commit every new value together, and report any durability error. An expected value of `null` requires an absent key. Plain single-row stores cannot initiate a new opening. The reader still accepts the earlier storage interface.

`FileStorage` writes the batch to an exclusive owner-only temporary file in the same directory, [syncs the file](https://nodejs.org/docs/latest-v24.x/api/fs.html#fsfsyncsyncfd), renames it over the ledger and syncs the directory. It then reads the committed rows back before continuing. Ignore leftover temporary files after a crash and keep them private. A failure after rename can leave the new ledger visible. Stop and reconcile the original request on any error. These tests cover process interruption on a local filesystem. They do not establish hardware power-loss guarantees or serialize independent processes.

### Forced shutdown tests

Each test terminates only a disposable owner child with `SIGKILL`. A new process gets the same ledger path and local connections without the original request ID. The provider stays offline. Core and LND keep running during the interruption.

| Stop point | Expected result |
| --- | --- |
| Immediately before and after the wallet lock | Both restart at `reserved`. The local reservation survives in both cases. Core holds the lock only after the RPC. |
| Immediately before and after wallet signing | Both restart at `signing`. No funding transaction was submitted. |
| After saving the verified bytes | The restart finds `signed` and retains the exact bytes. |
| Immediately before and after submission | Both restart at `publishing`. Only the second run finds the transaction in Core's mempool. |
| After saving Core's acceptance | The restart finds `submitted` and the exact transaction. |
| One block before cancellation, offline until late confirmation | No trusted observation exists. The monitor reports `unresolved`. |
| One block before cancellation, then before and after committing the cancellation observation | The first interrupted write leaves no observation. A fresh local review while still at expiry saves the checkpoint. It survives owner death and an LND restart. Six late confirmations then report `confirmed-after-cancellation`. |

The eight funding tests reject a repeat with the same request ID and a fresh request for the same coin. The two published cases also follow a native force-close and sweep. The two cancellation tests never request recovery signatures. The unit tests additionally stop the process on each side of the ledger rename and inject file and directory sync failures.

## Monitor delayed funding

`getLndRegtestRecoveryStatus(core, lnd, storage, requestId, checkpoint?)` returns a read-only snapshot with the request ID, original txid, block height, tip hash, expected expiry height, confirmations, observed spends and one of the following states. It requires a saved recovery record and a common regtest chain tip. Changed tips, inconsistent evidence or RPC failures can interrupt the lookup. Preserve the existing records on error.

| State | Meaning |
| --- | --- |
| `waiting` | LND still has the pending channel and the countdown matches the ledger. |
| `expiry-near` | The pending channel is inside the monitoring margin. |
| `open` | LND lists the channel and the funding output is confirmed. The peer can still be offline. |
| `canceled-unconfirmed` | LND has canceled the opening and Core still sees the unconfirmed output. |
| `confirmed-after-cancellation` | A local cancellation checkpoint from the expiry block is still on the active chain. LND reports the matching `FUNDING_CANCELED` record with zero channel ID, expected peer, capacity and balance. Neither the open nor pending list contains this point. First inclusion was strictly after the saved deadline and depth is at least six blocks or the negotiated depth, whichever is larger. |
| `conflicting-input` | A different transaction spends the exact payer or provider input. |
| `funding-spent` | A transaction spends the channel output. This can be a close. A spend alone cannot establish that the owner received a sweep. |
| `reorged` | The chain is shorter than the saved checkpoint or a different block occupies that height. This takes precedence over the current observations. |
| `unresolved` | Evidence is missing, inconsistent or outside the search window. This includes late confirmation without an observed cancellation and insufficient depth. |

**No status authorizes a signature, retry, unlock or close.** An opening can be canceled while the original transaction remains valid.

## Check the earlier observation after a fork

Use `captureLndRegtestCheckpoint(core, lnd, storage, requestId)` to make a fresh local observation and save it once. It accepts an open channel, a competing input spend, a spent funding output or an unconfirmed cancellation observed at the exact expiry height. It never accepts a caller-supplied snapshot. The first checkpoint is immutable. Read it with `loadLndRegtestCheckpoint(storage, requestId)`. The normal recovery lookup automatically compares it with [Core's active chain](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/getblockhash/).

An optional fifth argument can still compare a previous local snapshot for a reorg. It cannot replace a saved observation or establish late confirmation on its own. If the owner misses cancellation and returns after inclusion, the result is unresolved. Do not reconstruct the missing observation from the closing row or the provider. A checkpoint alone cannot prove that the channel never updated.

If [gettxout](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxout/) cannot find the signed funding output, the monitor checks both input outpoints and the channel output. It reads [mempool spenders](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxspendingprevout/) before and after walking up to **12 blocks** back from the shared tip. It rejects changes between those two mempool reads. Each `spends` entry identifies the target (`payer`, `provider` or `funding`), spending txid and depth. Zero depth means the spender was in the local mempool. The original transaction spending its two inputs is expected. An empty result cannot prove that either input is safe to reuse. The 12-block bound limits local RPC work and has no finality meaning.

The two conflict tests use the isolated miner to include a competing transaction spending one fixture coin back to the same wallet. They disconnect that block, mine an empty branch and observe the conflict in the mempool. The miner then includes the original signed funding transaction for six confirmations and disconnects those blocks as well. The saved observations detect both forks. Each run counts one funding signature request, one submission and no explicit unlock through Roux. Attempts with the same request ID and with a new ID for the reserved coin both fail.

## How the late recovery test works

The disposable miner holds the signed transaction in its mempool for the full [LND timeout](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3291-L3352). The test saves the exact cancellation block and outpoint while unconfirmed, restarts LND and only then permits inclusion. It checks that the cancellation block remains on the same chain. A mismatched block hash must stop the test before either signature.

The reorg case disconnects the cancellation block plus six descendants and mines a different branch. The same funding transaction reaches seven confirmations on the new branch. The old cancellation checkpoint now returns `reorged`. The test calls the recovery guard with a signing stub that fails if invoked and checks zero calls.

Only the test harness has access to WalletKit signing. In the separate run with intact history, it checks the saved commitment again, prepares the sweep first and asks stock LND to sign the two PSBTs. No private keys leave LND. Core rejects a premature sweep. After the 144-block relative delay the harness confirms the exact payout in LND. The provider has been offline since before the payer signed.

**Never broadcast a historical commitment for a channel that could have activated or updated.** An old commitment may be [revoked](https://github.com/lightning/bolts/blob/master/03-transactions.md#to_local-output), allowing the peer to take the delayed output. This fixture controls the entire history of a never-active channel. A backup and a status snapshot alone cannot establish that history.

## Remaining limits

Regtest only. The experiment relies on trusted local nodes, an intact LND database and a single ledger writer. It cannot guarantee an active link, eventual confirmation or recovery after data loss. The tests use one isolated regtest miner. They do not model competing miners, live relay policy, extended outages, delayed publication, a channel that has updated, concurrent writers, host failure or safe release of a reserved coin. A third-party payer with only a node URI still lacks the owner's authenticated local view.
