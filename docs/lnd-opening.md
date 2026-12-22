# Fund your own stock LND channel on regtest

Use a separate Bitcoin Core wallet and LND under the same owner's control. Beignet opens a v1 anchor channel and signs its own Bitcoin input first. Roux checks the opening against both local nodes. The owner can publish the transaction without sending a signature to the provider.

This is an opt-in regtest experiment. It needs two confirmed P2WPKH coins and one channel output with no change. It has no service fee. The provider and owner exchange test data locally. The interruption tests run the owner or provider in a separate process. There is no live order service.

To try the full flow, use the [connected Roux Web test](https://github.com/coreyphillips/roux-web/blob/feat/channel-funding-preview/docs/channel-regtest.md). See the [pilot assessment](lnd-pilot.md) for the release decision.

## Reproduce the 88 regtest cases

Use sibling checkouts of [Beignet #2281](https://github.com/coreyphillips/beignet/pull/2281) and [Roux #10](https://github.com/coreyphillips/roux/pull/10). Build Beignet first, including its optional `better-sqlite3` native binding for the provider store. Put `bitcoind`, `bitcoin-cli`, `lnd` and `lncli` on PATH. The test ran with Bitcoin Core 30.99 and stock LND v0.21.0-beta built with WalletKit and router RPCs. Set `LND_SOURCE` to the absolute path of a trusted, unmodified LND v0.21.0-beta Go source tree with its module dependencies available. Run these commands in Roux. The live tests use two local readers built against that tree. The history and interrupted recovery suites need the second reader. The unit tests need no Go toolchain.

```sh
npm ci
npm run link:beignet
tools_dir="$(mktemp -d)"
reader="$PWD/tests/wire/lnd-scb/main.go"
(cd "$LND_SOURCE" && go build -mod=readonly -o "$tools_dir/read-regtest-scb" "$reader")
history="$PWD/tests/wire/lnd-scb/history"
(cd "$LND_SOURCE" && go test -mod=readonly "$history/main.go" "$history/main_test.go")
(cd "$LND_SOURCE" && go build -mod=readonly -o "$tools_dir/read-regtest-history" "$history/main.go")
export PATH="$tools_dir:$PATH"
ROUX_LND_OPENING_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-opening-regtest.test.ts
ROUX_LND_DELAY_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-delayed-regtest.test.ts
ROUX_LND_CONFLICT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-conflict-regtest.test.ts
ROUX_LND_CRASH_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-crash-regtest.test.ts
ROUX_LND_PROVIDER_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-provider-regtest.test.ts
ROUX_LND_DELAY_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-deadline-regtest.test.ts
ROUX_LND_DELAY_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-history-regtest.test.ts
ROUX_LND_DELAY_REGTEST=1 ROUX_LND_EXIT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-exit-regtest.test.ts
```

Use a POSIX host with a local filesystem that supports syncing files and directories. Allow several minutes for each delayed case. The first three suites cover ten cases. The fourth suite covers eleven owner interruptions and five races. Append `--grep races` to the fourth command to run just the races. The fifth suite covers ten provider interruptions. The sixth suite covers seven deadline cases. The seventh suite covers five archive cases. The last suite covers six owner interruptions, seven concurrent recoveries, four node outages and twenty-three cases with a second miner. Append `--grep race-`, `--grep outage-` or `--grep fork-` to the last command to select a group. Run the long suites separately to reduce disk contention. The tests use disposable wallets, nodes and a local ledger. The payer selects 101,000 sats including a 1,000 sat miner fee. The provider contributes 50,000 sats. The sole output funds a 150,000 sat channel. The starting balance is 100,000 sats with a 1,500 sat reserve.

| Case | What to check |
| --- | --- |
| Provider stays online | LND pays a 1,000 sat invoice with exactly one confirmation. |
| Receiver requests six confirmations | The channel is pending with five left after the first block. LND pays after the sixth. |
| Provider stops after signing its input | LND restarts with the opening pending. Roux checks the saved opening, signs and broadcasts. Core accepts the transaction but the test drops the reply. A fresh ledger reader finds the matching output without signing again. LND force-closes the confirmed channel, waits for maturity and sweeps to its own wallet. |
| Funding waits 2,009 blocks | The provider stays offline. The miner includes the transaction with seven blocks left on LND's clock. Six confirmations arrive in time for LND to close and sweep normally. |
| Funding waits 2,016 blocks | LND cancels while the funding transaction is in the mempool. After restart and six late confirmations, LND reports `channel not found` on force-close. The isolated recovery test uses the saved opening to return 99,500 sats to LND after a fixed 500 sat sweep fee. |
| Cancellation block replaced | The same funding transaction confirms at the same height on a different branch. The old checkpoint reports `reorged` and the test refuses both recovery signatures. |
| Payer input spent elsewhere | The monitor identifies the conflicting transaction in a block and then in the mempool after disconnection. The original funding transaction can still confirm. |
| Provider input spent elsewhere | The same checks identify the provider's input. The payer's coin remains unspent on the conflicting branch. Roux refuses a second payment in both cases. |

The [receiving node sets the depth](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/server.go#L1602-L1622). LND v0.21.0-beta normally [scales the count from one to six](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnwallet/confscale.go#L21-L58) using capacity plus the pushed amount. The 150,000 sat fixture with a 100,000 sat push negotiated one. A separate run set the receiver's `--bitcoin.defaultchanconfs=6`. Wait for the required depth, an active link and a usable route. A funding confirmation alone cannot guarantee a payment.

The two native force-close cases each recovered 99,816 sats after a 184 sat sweep fee in the test environment. Future fees can differ. The close and sweep are additional recovery transactions. Only the opening takes one Bitcoin transaction.

## What the owner verifies

The `roux/lnd` entry point separates observation, an explicit regtest spend and a read-only status lookup.

1. Pin your own LND TLS certificate and use a local read-only macaroon for GetInfo, PendingChannels, ListChannels, ClosedChannels, ExportChannelBackup and [WalletKit DeriveKey](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/lnrpc/walletrpc/walletkit.proto). Keep both nodes' credentials on the owner's device. The provider supplies `evidence`, `providerSignedHex` and `receiverCommitmentPoint`. The last field relays LND’s public first per-commitment point from the opening exchange.
2. Approve the two identities, channel point, payer coin, capacity, starting balance, reserve ceiling, miner fee ceiling and expiry locally. Use lowercase compressed public keys, display outpoints such as `txid:0`, integer sats, Unix milliseconds and a fresh random 32-byte request ID in lowercase hex. Never construct approval by copying a provider response.
3. Use `observeLndOpening` to check the pending or initial active balance. A pending row alone omits the funding script. The observer reconstructs that script from the two funding keys, verifies LND's signature on the provider commitment and matches the anchored payout to LND's own payment key. An observation alone cannot trigger a payment.
4. Supply exact local indices to the observer or a bounded search such as `{ start: { funding: 0, payment: 0 }, count: 4 }`. Roux searches each family separately and derives at most 64 candidates per family. It never advances key indices. A used wallet needs local hints that cover its actual keys. The offline test advances each family by a different amount during setup.
5. Only `fundLndRegtestChannel` initiates a spend. Use a trusted, wallet-scoped Core RPC connection and a durable ledger shared by all processes using that wallet. The function requires a pending opening at the same chain tip. It checks [both unspent outputs](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxout/), wallet ownership, provider contribution, miner fee and provider signature. Before signing it verifies and stores the recovery data described below. It records the request and coin, [locks the payer coin](https://bitcoincore.org/en/doc/30.0.0/rpc/wallet/lockunspent/), then reads both inputs again. The local wallet signs last. Roux verifies both SIGHASH_ALL witnesses, stores the signed bytes and runs [testmempoolaccept](https://bitcoincore.org/en/doc/30.0.0/rpc/rawtransactions/testmempoolaccept/) before local broadcast.

### Ask for confirmation after local verification

A trusted local caller of `fundLndRegtestChannel` can supply `approve(review)`. Roux presents a frozen summary of the checked nodes, input and channel point, balances, costs, confirmation depth and deadlines. The callback receives no credentials, signed transaction or backup bytes. Only a literal `true` proceeds. A refusal, exception or expired review stops before the wallet reservation. After approval Roux checks the pending channel, funding window, chain tip and both inputs before reserving the payer coin. It checks both inputs again after locking. A caller that omits the callback is responsible for prior approval of the exact terms.

The web test keeps the callback on the server. The browser can only accept or decline a specific decision. It cannot supply a replacement transaction, recipient, invoice or amount.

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

### Coordinate attempts from the same wallet

Use **one private ledger per payer wallet and network** on a local POSIX filesystem. Upgrade all writers together. A second window should look up the existing request, even if the first window closed. An error or a timeout never frees a request or a coin.

1. **Reserve in the ledger.** The request ID and payer outpoint must both be unused. The index, request, recovery evidence and coin mapping commit together before any wallet mutation. If an unrelated request extends the index first, Roux can rebuild the batch up to three times after a rejected comparison. It never repeats a wallet call or a write with an uncertain outcome.
2. **Claim in Core.** A [persistent lock can also cover an already locked coin](https://github.com/bitcoin/bitcoin/blob/v30.0/src/wallet/rpc/coins.cpp#L300-L319). Roux first requests a nonpersistent lock, which rejects an existing lock. It immediately [makes the lock persistent](https://bitcoincore.org/en/doc/30.0.0/rpc/wallet/lockunspent/) without unlocking. If either step fails, stop at `reserved`. A crash between calls may leave only an in-memory wallet lock. The ledger still blocks another attempt.
3. **Recheck before each action.** Roux looks for the selected outpoint in `listlockunspent` before signing and again before publication. If the lock is missing, keep the saved step and stop. Wallet locks have no owner token. Another client with wallet access can remove or replace a lock or explicitly spend the coin. A wallet check and the next RPC are separate operations.

#### Storage contract

`FileStorage` uses [Node's built-in SQLite](https://nodejs.org/api/sqlite.html) to hold a [write transaction](https://www.sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions) on a stable sibling file named `<ledger>.roux-lock`. It stores no wallet data there. **Leave that file in place.** A busy writer waits up to two seconds for the lock and fails if it cannot acquire it. Process exit releases the OS lock. The durable reservation in the JSON ledger survives.

Both ordinary saves and conditional batches acquire the lock before reading, then write a private temporary file, [sync it](https://nodejs.org/docs/latest-v24.x/api/fs.html#fsfsyncsyncfd), rename it and sync the parent directory. No RPC runs under that lock. Readers see complete replacements. A failure after rename can leave the new ledger visible. Keep leftover temporary files private. Use regular files without links. Avoid network filesystems, independent copies and writers that bypass the lock.

Custom stores must serialize `commitWalletData(changes)` against all writers, check every expected value and commit the entire batch durably or throw. An expected value of `null` requires an absent key. Only a definite comparison failure with no changes may throw `WalletDataConflict`. A store without conditional writes can still read the journal. Serializing individual file writes does not make other workflows such as swaps safe for simultaneous use.

#### What the races test

Two independent owner processes each complete the local review. For a shared ledger, the parent releases them together at their last tip check before reservation. For the separate-ledger test, the parent holds both at the first wallet claim. The harness counts payer RPCs and checks the transaction presented for signing.

| Race | Expected outcome |
| --- | --- |
| Same request and opening | One reservation, one signature and one submission. The other owner makes no wallet mutation. |
| New request for the same coin, winner dies after reservation | One `reserved` record. Neither process reaches the wallet lock. |
| Two providers and two different pending openings, winner dies immediately after signing | Only the winning transaction reaches the signer. The shared ledger records `signing`. Neither transaction is submitted. The coin remains locked after the payer wallet reloads. |
| Winner dies after Core accepts submission | A fresh owner finds `publishing` and matches the saved bytes to the mempool. Both published races also verify the native close and sweep. |
| Two different openings with separate ledgers and the same live Core wallet | Both ledgers record a reservation. Core rejects one claim. Only one signature is requested. Reloading the wallet preserves the lock. This checks an extra safeguard. Separate ledgers cannot provide a common history. |

The opening suite also removes the lock from another client immediately before each lock check. Loss before signing prevents a signature. Loss before publication leaves the signed transaction unsubmitted. Both retain the reservation. File tests hold a writer across rename, check that ordinary and conditional writes time out, kill the holder and verify the next writer respects the saved coin.

### Forced shutdown tests

Each test terminates only a disposable owner child with `SIGKILL`. A new process gets the same ledger path and local connections without the original request ID. The provider stays offline. Core and LND keep running during the interruption.

| Stop point | Expected result |
| --- | --- |
| Before the claim, after the claim and after persisting the lock | All three restart at `reserved`. Core holds the lock only after the claim. |
| Immediately before and after wallet signing | Both restart at `signing`. No funding transaction was submitted. |
| After saving the verified bytes | The restart finds `signed` and retains the exact bytes. |
| Immediately before and after submission | Both restart at `publishing`. Only the second run finds the transaction in Core's mempool. |
| After saving Core's acceptance | The restart finds `submitted` and the exact transaction. |
| One block before cancellation, offline until late confirmation | No trusted observation exists. The monitor reports `unresolved`. |
| One block before cancellation, then before and after committing the cancellation observation | The first interrupted write leaves no observation. A fresh local review while still at expiry saves the checkpoint. It survives owner death and an LND restart. Six late confirmations then report `confirmed-after-cancellation`. |

The nine funding tests reject a repeat with the same request ID and a fresh request for the same coin. The two published cases also follow a native force-close and sweep. The two cancellation tests never request recovery signatures. The unit tests additionally stop the process on each side of the ledger rename and inject file and directory sync failures.

## If the provider disappears

A disconnect tells the owner nothing about whether the provider signed. Keep the original request, funding transaction and wallet records. If the owner has already started funding, look up that attempt before doing anything else. Do not pay again, unlock the coin or treat a replacement offer as the original.

The [provider tests](../tests/wire/lnd-provider-regtest.test.ts) use two independent records. Beignet reserves both outpoints in its own SQLite store before negotiation. Roux keeps the owner’s approval and payment history separately. Neither the provider’s reservation nor a status report authorizes the payer to sign.

- In eight cases the provider stops before storing a verified input signature. These include the interval after Core signed and before the provider saved the reply. The provider retains the reservations and returns no offer. Roux never starts a payment. Both inputs remain unspent.
- In two cases the provider stops after saving its exact signature, before or after delivery. A fresh process checks the stored channel, wallet lock, live inputs and witness. Only the original partial transaction passes. A backup taken before signing still blocks reuse and supplies no signature.
- In those two signed cases the test owner independently approves the terms and verifies its own LND, backup, both inputs and the provider’s signature. Each run checks one payer signature, one submission and a native close and sweep with the provider offline. A subsequent provider review refuses to return an offer once the inputs have been spent.

The test uses a local handoff. An authenticated service, safe release of unused reservations and detection of an entire wallet rolled back before the first reservation remain open.

## Monitor delayed funding

`getLndRegtestRecoveryStatus(core, lnd, storage, requestId, checkpoint?)` returns a read-only snapshot with the request ID, original txid, block height, tip hash, expected expiry height, confirmations, observed spends and one of the following states. It requires a saved recovery record and a common regtest chain tip. Changed tips, inconsistent evidence or RPC failures can interrupt the lookup. Preserve the existing records on error.

| State | Meaning |
| --- | --- |
| `waiting` | The pending countdown, inclusion height and remaining depth match Core and the ledger. |
| `expiry-near` | The pending channel is inside the monitoring margin. |
| `open` | LND lists the channel and the funding output has at least the negotiated depth. The peer can still be offline. |
| `canceled-unconfirmed` | LND has canceled the opening and Core still sees the unconfirmed output. |
| `confirmed-after-cancellation` | A local cancellation checkpoint from the expiry block is still on the active chain. LND reports the matching `FUNDING_CANCELED` record with zero channel ID, expected peer, capacity and balance. Neither the open nor pending list contains this point. First inclusion was strictly after the saved deadline and depth is at least six blocks or the negotiated depth, whichever is larger. |
| `conflicting-input` | A different transaction spends the exact payer or provider input. |
| `funding-spent` | A transaction spends the channel output. This can be a close. A spend alone cannot establish that the owner received a sweep. |
| `reorged` | The chain is shorter than the saved checkpoint or a different block occupies that height. This takes precedence over the current observations. |
| `unresolved` | Evidence is missing, inconsistent or outside the search window. This includes late confirmation without an observed cancellation and insufficient depth. |

**No status authorizes a signature, retry, unlock or close.** An opening can be canceled while the original transaction remains valid.

## When the wallet signed but Core sees no transaction

The [deadline tests](../tests/wire/lnd-deadline-regtest.test.ts) use a real signed transaction and a disposable miner. The provider is offline. The owner process stops after persisting the signed bytes or immediately before submission. The test harness retains a separate copy of the original signer response. No wallet recovery call sends it.

- While the copy is held, both inputs remain unspent and the mempool stays empty. A fresh process sees the original reservation and backup. An absent output gives `unknown` in the funding lookup and `unresolved` in the recovery lookup, even if LND canceled the opening.
- The miner receives that copy once. The test compares the confirmed bytes with the owner's saved transaction. It checks the original request, fresh requests for the same coin and the exact contents of the ledger at every observation.
- In the control case Core receives the transaction immediately. The miner delays inclusion. With one block left the original owner record says `submitted` and the pending channel reports `expiry-near`.
- The tests read the channel again after restarting LND at the same tip and at six confirmations. The test signer rejects a caller-supplied cancellation record without a matching saved observation.

### Which block matters?

In this fixture, height 107 plus LND's 2,016-block window gives block 2,123. If the agreed depth is six, a first confirmation at 2,118 reaches six at 2,123. A first confirmation at 2,123 reaches six at 2,128. The test covers both cases. Roux checks that Core's depth agrees with LND's pending confirmation height and remaining count. A mismatch or an open row below the agreed depth stays unresolved.

With one confirmation required, we observed an open channel at 2,122 and a canceled opening with a confirmed Bitcoin output at 2,123 in separate runs. The cancellation persisted across restart. With six required, the sixth confirmation at expiry can leave the channel open or canceled. In nine repeated Beignet runs, six opened and three canceled. In the canceled cases LND could not close the channel even though Core showed six confirmations. First inclusion at expiry left it canceled even at six confirmations. LND [handles the timeout and confirmation separately](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3018-L3056). Check the actual channel point and keep both records. Do not rely on the same winner in another run.

**An exact-deadline confirmation cannot establish confirmation after cancellation.** For the late recovery test below, a cancellation checkpoint requires the unconfirmed output to be visible at expiry. In the withheld case, the test observes cancellation before submitting anything. When funding later confirms at 2,124, the missing checkpoint keeps the result unresolved. The checkpoint path refuses a historical close even at six confirmations. No status authorizes another signing attempt.

## Check the earlier observation after a fork

Use `captureLndRegtestCheckpoint(core, lnd, storage, requestId)` to make a fresh local observation and save it once. It accepts an open channel, a competing input spend, a spent funding output or an unconfirmed cancellation observed at the exact expiry height. It never accepts a caller-supplied snapshot. The first checkpoint is immutable. Read it with `loadLndRegtestCheckpoint(storage, requestId)`. The normal recovery lookup automatically compares it with [Core's active chain](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/getblockhash/).

An optional fifth argument can still compare a previous local snapshot for a reorg. It cannot replace a saved observation or establish late confirmation on its own. If the owner misses cancellation and returns after inclusion, the result is unresolved. Do not reconstruct the missing observation from the closing row or the provider. A checkpoint alone cannot prove that the channel never updated.

If [gettxout](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxout/) cannot find the signed funding output, the monitor checks both input outpoints and the channel output. The ordinary lookup covers up to **12 recent blocks**. With a displaced prior observation, [Roux](../src/direct-funding/lnd-chain.ts) follows the saved headers back to a block still on the active chain. It walks the active blocks backwards from the shared tip, checking each hash and height and verifying that the branches join at that ancestor. It covers the full replacement branch and at least the ordinary window when available.

The monitor compares [mempool spenders](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/gettxspendingprevout/) before and after the scan and rechecks the tip. Each `spends` entry identifies the target (`payer`, `provider` or `funding`), spending transaction ID and depth. Zero depth means the spender was in the local mempool. Roux excludes the original funding transaction. The status remains `reorged` even when the monitor identifies a conflict.

The single-call lookup permits up to **288 blocks per branch** to bound local RPC work. This limit has no finality meaning. Missing data, inconsistent ancestry, a changed tip or mempool spender, or either branch exceeding the limit makes the review fail without partial results. A lookup with no displaced observation can miss older spends. Keep the original records and reservation in either case. An empty result cannot establish that a retry is safe.

The two conflict tests use the isolated miner to include a competing transaction spending one fixture coin back to the same wallet. They disconnect that block, mine an empty branch and observe the conflict in the mempool. The miner then includes the original signed funding transaction for six confirmations and disconnects those blocks as well. The saved observations detect both forks. Each run counts one funding signature request, one submission and no explicit unlock through Roux. Attempts with the same request ID and with a new ID for the reserved coin both fail.

## Resume a long replacement scan

The ordinary `getLndRegtestRecoveryStatus` remains read-only. If it cannot cover the replacement branch in one review, call `resumeLndRegtestRecoveryScan` from `roux/lnd` explicitly. It requires the signed funding attempt, a displaced local observation and a missing funding output. Use the original ledger and a **separate private progress file**. Do not replace a retained checkpoint with a newer observation.

```ts
import { FileStorage } from 'roux';
import { resumeLndRegtestRecoveryScan } from 'roux/lnd';

const progress = new FileStorage(progressPath);
const result = await resumeLndRegtestRecoveryScan(
    core, lnd, ledger, requestId, progress, originalObservation
);
if (result.state === 'scanning') {
    // Schedule another call with the same arguments, even after restart.
    console.log(result.phase, result.cursorHeight, result.restarted);
} else {
    // The original observation is displaced. Review evidence locally.
    console.log(result.state, result.spends);
}
```

The last argument can be omitted when the ledger already contains the original checkpoint. Keep the original observation separately if using the optional argument. Each call checks both nodes, then processes at most 96 old headers or active blocks in total. During `headers` the cursor moves down toward the common ancestor. During `blocks` it moves up toward the active tip. Pending results have no spend list. A completed comparison reports `reorged` and the final spend evidence. It never authorizes a retry, unlock, signature or broadcast.

The [scanner](../src/direct-funding/lnd-rescan.ts) binds progress to the request, original block and exact outpoints, including the earliest confirmed spend in the observation. Both scanners recheck that block even if the fork starts later. Only confirmed matches persist. Each batch checks the relevant mempool spenders before and after the walk and the tip before and after the conditional write. FileStorage serializes that write across processes. A competing writer can cause a conflict. Reopen the same files and review again. If a crash loses the progress file, the scan starts over from the original observation. A corrupted record, inconsistent parent or failed write stops review. A missing block pauses review as described below.

When the tip grows, the saved tip must still be active. Before continuing the active branch, Roux verifies the saved ancestor and cursor. If the saved tip, ancestor or block cursor left the active chain, Roux drops the prior matches and starts from the original block. A pending result then reports `restarted: true` for that call. A progress file is a private cache. Its checksum detects accidental corruption and cannot authenticate an untrusted backup or replace the original ledger.

## When Bitcoin Core has pruned a required block

A pruned node can have the right tip and still lack an older block body. With the same ledger, original observation and separate progress store, call `resumeLndRegtestRecoveryScan` as above. A confirmed pruning error on a synced regtest node produces a `scanning` result with `missingBlock.height` and `missingBlock.hash`. The cursor stops immediately before that block. Earlier matches stay private. Roux checks the active hash and header against the verified parent before saving the contiguous prefix.

The monitor makes no peer requests. If you choose to retrieve history, use an existing connection to a peer that retains the block. Select its current numeric ID on your local Core node. The peer can see which block you request. You can also restore block availability separately.

```ts
import { requestLndRegtestScanBlock } from 'roux/lnd';

if (result.state === 'scanning' && result.missingBlock) {
    const transfer = await requestLndRegtestScanBlock(core, result, peerId);
    // 'requested' means Core scheduled the transfer.
    // 'available' means Core already has the block.
    console.log(transfer, result.missingBlock.height);
}
```

Once Core can read the block, resume the same scan. Only the scan advances verified progress. After a disconnect, lost response or restart, resume first and check the next gap before deciding whether to request it. Recheck the peer ID after reconnecting. A changed tip invalidates an old request. A later block cannot fill an earlier gap.

[Bitcoin Core's getblockfrompeer](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/getblockfrompeer/) schedules one transfer. A peer may never deliver it. The block can be pruned again, and the transfer does not recover undo data. Roux checks actual [getblock](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/getblock/) results instead of inferring availability from a prune height. Other RPC errors, missing headers, broken ancestry or failed writes stop review. Keep the original funding evidence and reservation. Restoring block data cannot recover lost wallet records or authorize a retry.

### If the chain changes or every history source disconnects

Resume from the original observation even if a peer disconnected before you saw the reply. Check the latest gap against the peers you selected for this Core session. Get current IDs from [getpeerinfo](https://bitcoincore.org/en/doc/30.0.0/rpc/network/getpeerinfo/). Select them again after restarting Core or reconnecting. An ID identifies a connection, so do not save it as a peer identity.

```ts
import { getLndRegtestScanSources } from 'roux/lnd';

if (result.state === 'scanning' && result.missingBlock) {
    const sources = await getLndRegtestScanSources(core, result, selectedPeerIds);
    if (sources.state === 'connected') {
        // Present the current selection to the owner. No transfer has started.
        console.log(sources.peerIds);
    }
}
```

| Result | What to do |
| --- | --- |
| `available` | Core can already read the block. Resume the scan to check its contents and parent. |
| `disconnected` | None of the selected peers has a live connection. Preserve the records and reservation. Wait for local data or a source you select. |
| `connected` | Review the matching IDs before explicitly requesting the block from one peer. A connection cannot guarantee delivery. |

The source check never connects to peers or schedules a download. A changed tip during peer inspection, block lookup or a successful request invalidates the result. A scheduled transfer can still finish. Do not blindly repeat it. Call the scan again with the same original records. If the old tip left the active chain, the scanner discards prior matches and starts from the original block, even if the requested hash survived. No scan or peer state authorizes payment.

### When a connected archive stalls

Use `createLndRegtestBlockTransfer` when you want to wait for the block and decide whether to change sources. Start with the latest missing block and the current IDs you chose on this Core node. Keep one handle for that gap. Each call can submit **one** request to the peer you name.

```ts
import { createLndRegtestBlockTransfer } from 'roux/lnd';

if (result.state === 'scanning' && result.missingBlock) {
    const transfer = createLndRegtestBlockTransfer(core, result, [primaryId, backupId]);
    const status = await transfer.request(primaryId, 5_000);
    console.log(result.missingBlock.height, status);
    // Only on a separate choice by the owner for this same gap:
    // await transfer.request(backupId, 5_000);
}
```

| Result | Meaning |
| --- | --- |
| `available` | Local Core read the exact height and hash on the expected tip. Resume the scan to verify the contents and advance the cursor. |
| `stalled` | Core acknowledged scheduling. The peer was still connected and the block was missing when the wait ended. |
| `no-reply` | The scheduling reply was still outstanding when the wait ended. The request may have reached Core. |
| `disconnected` | The selected connection was absent and the block was missing at the last check. Review the current peer IDs. |

The wait in milliseconds starts at submission. Local inspection calls use the RPC client's own timeouts. Other RPC failures and a changed chain stop the attempt. A timeout cannot cancel the download. After any interruption, resume the original scan and confirm the same gap before choosing another source. A block can arrive while you decide. Roux checks local availability again before sending the next request. If the scan moved, Core restarted or the peers reconnected, discard the handle and start with fresh evidence and IDs.

[Bitcoin Core may ignore an earlier response](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/getblockfrompeer/) after another request for the same block. A peer can learn which block you ask for. No source is selected automatically. Overlapping calls and duplicate submissions to one peer are blocked on the same handle. This guard is in memory and does not coordinate separate processes. If every selected peer fails, leave progress and reservations intact. A fresh attempt requires an explicit choice after reviewing the scan again.

### Multiple processes using the same Core node

Use the shared helpers for every requester. Give all of them the **same private local directory per Core node** on a POSIX filesystem with durable writes and SQLite locking. Keep the directory separate from the scan, the wallet and the funding ledger. Use Node with `node:sqlite` and connect `BitcoinCoreChain` directly to your local Core RPC endpoint. A proxy that can switch backends breaks the connection guarantee.

For a **new installation only**, call `initializeLndRegtestHistory(directory)` from `roux/lnd` once, separately from startup. Both `directory` and its sibling `directory + '.roux-history'` must be absent under an existing private parent. The sibling holds the authoritative record and the locks. Keep it outside any restore of the working directory. Use the same path in every process. Review and submission never initialize a missing installation.

```ts
import { reviewLndRegtestBlockTransfer, requestSharedLndRegtestBlock } from 'roux/lnd';

if (result.state === 'scanning' && result.missingBlock) {
    const review = await reviewLndRegtestBlockTransfer(core, result, directory);
    if (review.state === 'missing' && !review.inFlight) {
        // Show current connections and any previous attempt to the owner.
        // chooseSource is your own UI. Canceling it sends nothing.
        const chosen = await chooseSource(review.sources, review.previousAttempt);
        if (chosen) {
            const status = await requestSharedLndRegtestBlock(
                core, result, directory, chosen, review.previousAttempt, 5_000
            );
            console.log(status);
        }
    }
}
```

Review is read-only. It lists connected peers with [v2 session IDs](https://bitcoincore.org/en/doc/30.0.0/rpc/network/getpeerinfo/). A session identifies a connection and cannot authenticate the archive's operator. Core can reuse a numeric ID after a restart. Roux checks the selected address, session, block hash and tip, then submits through the same RPC socket used for the final checks. It refuses a replacement socket. A disconnected source requires a new review and choice. Connections without a v2 session are ineligible for this path.

| Additional result | What to do |
| --- | --- |
| `busy` | Another process is requesting this hash, recording an attempt or repairing the directory. Check the local scan later. |
| `in-flight` | Core reports that height outstanding on at least one connection. Wait for it to clear or for the block to arrive. Core reports heights, so this check can also defer a different block at the same height. |
| `review-required` | The installation, previous approval, gap or connection changed. Resume the scan and inspect the latest connections before making a fresh choice. |

The [history store](../src/direct-funding/lnd-history-store.ts) checks the directory identity and matches `requests.json` against the sibling's `anchor.json`. Both hold a random installation ID and the latest random attempt ID per block. The first request requires a null prior ID. Every subsequent request requires the latest ID and a fresh decision. Roux commits the anchor first, then the working copy, before dispatch. No peer address, session or wallet key goes into either record. SQLite locks in the sibling survive replacement of the working directory and release on process exit.

#### Recover a missing, replaced or outdated directory

1. **Stop requesting blocks.** Keep the original wallet reservation, journal and scan. Check whether the block arrived locally. A timeout or missing reply cannot tell you whether Core received the request.
2. Check that the sibling is the original, current one. If the working path still exists, move it aside intact under the same private parent. Never delete locks, restore the sibling from the same backup or copy an old request file over the anchor.
3. Call `recoverLndRegtestHistory(directory)` from `roux/lnd`. If it returns `busy`, wait for other processes and check the path again. Simultaneous repairs can all report `busy`. If the path is still absent, let one process repeat the repair. Recovery refuses an occupied path. It preserves the latest attempt ID for every block, changes the installation ID and installs a new directory by rename. It cannot contact a peer. If interrupted before installation with the working path still absent, repeat this step with the intact sibling.
4. After `recovered`, resume the original scan. Discard **every** earlier selection, even one made before the first request. If the block is still missing, review again. Wait for an outstanding transfer or explicitly select a current source. Only the scan can verify and save progress.

If the sibling is missing, unreadable or also rolled back, stop. An old copy alone cannot establish which requests reached Core. Matching rollbacks of both records on the original filesystem can be indistinguishable from current state. Do not initialize over missing history. Older experimental directories without an anchor cannot be adopted automatically. Separate directories, single-process helpers and other RPC clients bypass this coordination.

## How the late recovery test works

The disposable miner holds the signed transaction in its mempool for the full [LND timeout](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/funding/manager.go#L3291-L3352). The test saves the exact cancellation block and outpoint while unconfirmed, restarts LND and only then permits inclusion. It checks that the cancellation block remains on the same chain. A mismatched block hash must stop the test before either signature.

The reorg case disconnects the cancellation block plus six descendants and mines a different branch. The same funding transaction reaches seven confirmations on the new branch. The old cancellation checkpoint now returns `reorged`. The test calls the recovery guard with a signing stub that fails if invoked and checks zero calls.

Only the test harness has access to WalletKit signing. In the separate run with intact history, it checks the saved commitment again, prepares the sweep first and asks stock LND to sign the two PSBTs. No private keys leave LND. Core rejects a premature sweep. After the 144-block relative delay the harness confirms the exact payout in LND. The provider has been offline since before the payer signed.

**Never broadcast a historical commitment for a channel that could have activated or updated.** An old commitment may be [revoked](https://github.com/lightning/bolts/blob/master/03-transactions.md#to_local-output), allowing the peer to take the delayed output. This fixture controls the entire history of a never-active channel. A backup and a status snapshot alone cannot establish that history.

## When the owner missed cancellation

The [history suite](../tests/wire/lnd-history-regtest.test.ts) exercises a separate, test-only exit. The owner process dies after recording the payer signature. The provider is already offline. The signed transaction reaches the isolated miner while the owner is absent. The owner returns only after six confirmations. The public monitor still reports `unresolved` for a confirmed, canceled opening with no retained checkpoint. This test never creates a replacement checkpoint or uses this path if one already exists.

1. Stop the original disposable LND cleanly. Its [local reader](../tests/wire/lnd-scb/history/main.go) takes a read-only descriptor on stdin and opens a private copy of the regtest bbolt database with migrations disabled. The helper never signs. LND [archives the state and close summary](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/channeldb/channel.go#L4145-L4204) as part of closing.
2. Require a matching incoming anchor channel with a positive confirmation requirement, a local funding cancellation and no current channel. LND [clears the pending flag on opening](https://github.com/lightningnetwork/lnd/blob/v0.21.0-beta/channeldb/channel.go#L1720-L1747). The archive must still be pending with no short channel ID, next revocation point, sent or received value, updates or HTLCs. Both commitments must be at height zero.
3. Restart the receiver. Match its identity, cancellation, keys, balances, original commitment bytes and peer signature to the saved terms and verified backup. Core must see the exact signed transaction in its first block at or after expiry and the original output unspent. Require an unpruned isolated miner with just the active tip in [getchaintips](https://bitcoincore.org/en/doc/30.0.0/rpc/blockchain/getchaintips/). Recheck the ledger, tip, transaction and channel before both signatures and before returning the signed pair.
4. For an eligible opening the harness verifies the delayed sweep before completing the close. The same checks on the payout, early sweep rejection and 144-block delay apply. The six-confirmation recovery threshold is a test precaution independent of the channel opening policy.

| Case | Required outcome |
| --- | --- |
| First inclusion one block late | Recover 99,500 sats to LND with no provider or checkpoint. |
| First of six confirmations at expiry | Match the recorded inclusion if present and recover 99,500 sats after cancellation. |
| First of one at expiry | Follow the observed result. Use a native close if LND opened, otherwise require all archive checks. |
| First inclusion one block early | Reject the archive path. The open channel can use the native close. |
| Disconnected cancellation block | Reject both recovery signatures even after seven confirmations on the replacement branch. |

**This depends on an intact original database and a controlled history.** A single visible chain tip cannot rule out an unknown branch, a restored database or a second copy of the node. A database copy can contain sensitive channel material. Never use a real node, upload a snapshot or rely on a provider's archive. The readers are local test dependencies. There is no public signing or recovery endpoint.

## Restart the owner during recovery

[Six opt-in cases](../tests/wire/lnd-exit-regtest.test.ts) terminate the recovery owner with `SIGKILL`. Bitcoin Core, stock LND and the local test fixture continue running. Each case uses an isolated chain and the full LND funding timeout. The checkpoint and archive paths retain their earlier eligibility checks. Signing and recovery publication remain outside the SDK.

### What the restart can trust

The first review binds the original request, funding outpoint, saved funding evidence, checkpoint if present, chain tip and wallet destination. The [journal](../tests/wire/lnd-scb/exit-journal.ts) writes a request record and an outpoint digest atomically with conditional updates and readback. A separate local wallet file records the decision and reserves each irreversible action before the RPC. The two files do not form a single atomic transaction. A missing or inconsistent reservation stops the owner. The digests check consistency and do not authenticate untrusted files.

Every [new process](../tests/wire/lnd-scb/exit-owner.ts) finds the original request and destination locally. The owner verifies that the reviewed block is still on the active chain. While signing, it reconstructs the original PSBTs from the verified backup, checks exact packet equality and verifies each retained signature before using it. The delayed sweep is prepared before completing the close. Both signed transactions must be saved before publication.

| Last durable evidence | Restart behavior |
| --- | --- |
| Reviewed decision | Recheck the original approval and funding eligibility before a first signature. |
| Signing started, reply missing | Stop. WalletKit may have returned a signature. Never request another automatically. |
| One or both replies saved | Verify the saved replies. Only request a signature that was never started. |
| Signed pair saved | Rebuild the same pair, verify the unspent output and check Core policy before publishing. |
| Publication started | Look for the exact transaction including witness bytes. If absent or different, stop. A lost receipt never authorizes resubmission. |
| Close confirmed | Pin the inclusion block. Check the original delayed output, its amount, script, unspent status and actual depth on each restart. |
| Sweep confirmed | Check the exact payout and its block again. A fork or a missing payout stops further action. |

### What the miner checks

Outside the explicit read-only scan, the [chain review](../tests/wire/lnd-scb/exit-chain.ts) uses a non-pruned regtest node with transaction indexing. It matches the full transaction in [Core](https://bitcoincore.org/en/doc/30.0.0/rpc/rawtransactions/getrawtransaction/) and checks its output separately. A spent funding output must lead to the exact saved close. A spent delayed output must lead to the exact saved sweep after its recorded publication attempt. An unknown spender blocks recovery.

For this 144-block [relative lock](https://bips.dev/68/), Core rejects the sweep at 143 close confirmations. At 144 confirmations, [testmempoolaccept](https://bitcoincore.org/en/doc/30.0.0/rpc/rawtransactions/testmempoolaccept/) allows it into the mempool for the next block. If the close confirms at H, the earliest payout block is H + 144. The owner uses chain height, never a timer or the time of restart.

- The two successful paths each interrupt ten times. WalletKit signs once per transaction and the owner publishes each exactly once. The 100,000 sat delayed output returns 99,500 sats after the 500 sat test fee.
- Two cases lose a signature before committing it. Two more stop after saving publication intent and before sending. Each refuses an uncertain retry. The close or payout may remain unavailable in these cases.
- After replacing the sweep block or the close branch, the isolated miner can include the exact original bytes again. The owner refuses the displaced history even at greater depth.

Protect the owner journal, wallet reservations, signed packets and node history as wallet data. These checks assume trusted local processes and at least one intact record of prior actions. Restoring both files to a consistent earlier version can erase that evidence. No production recovery, automatic retry or reorganization policy is implied.

## Multiple processes recovering one channel

For a quick check after installing dependencies, run the [four-process test](../tests/unit/lnd-exit.test.ts) without starting Core or LND. Two processes read one owner journal and two read a copy. Everyone shares one wallet file. Two writers lose at their owner journal, one loses at the wallet file and one reserves the sweep.

```sh
npx mocha --exit --timeout 20000 tests/unit/lnd-exit.test.ts --grep 'four processes'
```

The [live race tests](../tests/wire/lnd-scb/exit-races.ts) use the same receiving LND wallet and the same local reservation file across all owners of an opening. The receiver fixture supplies the path. Deriving it from an owner's journal name would let two copies use independent reservations. Each claim is specific to the funding outpoint and action, so another outpoint can still progress.

Two child processes prepare conditional writes from the same prior state. A barrier holds both just before the write. The parent counts every signing and publication attempt separately for each child. A test passes only if the losing write fails at the expected store and the losing process requests no external action. A timeout or an unrelated failure fails the test.

| Scenario | Expected result |
| --- | --- |
| One shared owner journal, original unused archive | One process wins the conditional owner write at review, each signature and each publication. |
| Separate copies of the owner journal, retained checkpoint | Each copy can record a local intent. Only one process can reserve that step in the common wallet file. |
| Winner dies before saving either signing reply | Release the second process after the winner exits. Its prepared write fails. A fresh owner stops at the unknown signature. |
| Winner dies before sending either transaction | The stale process loses its claim. Without the exact transaction a restart cannot resolve the publication. |
| Winner stays alive with a reply pending | A fresh reader stops on either signature and on either unsent transaction. After Core accepts each transaction, the reader can observe it without sending it. The original review copy stays blocked. |

The two simultaneous races repeat contention at all five steps. At each step the next pair starts from the winning journal. After confirmation two independent readers must find the recovered payout without another signature or send. The four interrupted races repeat the earlier steps with a delayed contender. The last case holds back responses from the active owner while other processes inspect the current and stale records.

Keep the original wallet reservations and the most advanced matching journal. A process exiting releases the file lock but leaves the reservation intact. The tests assume cooperating local processes using one trusted file per wallet on a local filesystem. Independent devices, deletion or rollback of both stores and clients that call WalletKit directly are outside this model. The reservation is enforced by the test owner. LND has no knowledge of that file.

## Restart Core, LND and the owner during recovery

The [outage tests](../tests/wire/lnd-scb/exit-outages.ts) use separate processes for the owner, Bitcoin Core and the stock LND receiver. The trusted test controller keeps running. The provider is offline. Run the following commands after the setup above.

```sh
npx mocha --exit tests/unit/lnd-exit-outage.test.ts
ROUX_LND_DELAY_REGTEST=1 ROUX_LND_EXIT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-exit-regtest.test.ts --grep outage-
```

The owner stops at a specific signing, publication or confirmation step. The controller sends `SIGKILL` to all selected children before waiting for any to exit. When both nodes are down, a new owner must stop. It must also stop after Core returns while LND is still down. The controller compares the full journal and wallet reservation files before and after every outage and checks for extra signing or publication calls.

| Case | What the owner must establish |
| --- | --- |
| `outage-restored` | Use the original cancellation checkpoint. After Core reloads the saved mempool, locate the exact close and sweep separately. Observe both without a second send. |
| `outage-missing` | Use the original unused archive. Drop the close from the local mempool on restart and repeat for the sweep. Two fresh owners must each stop on the unknown result. Only the separate miner can include the original bytes in this test. |
| `outage-components` | Stop LND with the owner, then Core with the owner. In this cookie-authenticated setup the still-running receiver reports a backend authentication error after Core restarts. Verify that the owner stops, then restart the same receiver and check the next block. |
| `outage-signature` | Lose the returned close signature before saving it. Even after both nodes return the signing outcome remains unknown. Neither publication is allowed. |

The first two runs interrupt all three processes after saving the sweep signature, after Core accepts each transaction, after recording the close block and after recording the payout. Each restart checks the original funding bytes and block, the chain tip, the LND identity and the canceled channel. The [transaction lookup](../tests/wire/lnd-scb/exit-chain.ts) checks the full signed bytes. A mempool result requires current membership. Once a block is pinned, the owner requires that same block on the active chain.

The miner holds a private test copy of each transaction accepted before the outage. In the missing case the miner includes that copy directly in a block. The owner cannot invoke the miner through its RPC connection. A transaction that never reappears can leave recovery blocked indefinitely. A missing transaction or a newly unspent input does not authorize another signature, send or unlock.

The experiment flushes confirmed chain state and reuses the original data directories. It covers process loss with intact storage. It leaves sudden host power loss, independent backup restoration and database rollback untested.

## When the chain changes while the owner is offline

Run the [twenty-three paired cases](../tests/wire/lnd-scb/exit-outages.ts) in Roux after the setup above. Each run has a new chain, a full LND deadline and a second Bitcoin Core process. The first command exercises the block checks without a miner.

```sh
npx mocha --exit tests/unit/lnd-chain.test.ts tests/unit/lnd-exit-outage.test.ts
ROUX_LND_DELAY_REGTEST=1 ROUX_LND_EXIT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-exit-regtest.test.ts --grep fork-
```

The second miner syncs over loopback, then disconnects. The controller waits for the owner, its Core node and LND to exit before changing the chain. Only the isolated miner invalidates blocks. On restart the original Core node receives the raw replacement blocks, selects the branch with more work and verifies the old and new transactions against their respective blocks. The original LND receiver must sync to the new tip.

| Case | Chain after the outage | Required behavior |
| --- | --- | --- |
| `fork-close` | The same signed close confirms at the same height on another branch. | Reject the displaced close block and preserve the sweep reservation state. |
| `fork-payout` | The same signed sweep confirms in a replacement block after a recorded payout. | Reject the displaced payout even with greater depth. |
| `fork-peer` | The provider's pre-signed initial commitment spends the channel output in place of the owner's close. | Identify the competing txid and stop before publishing the sweep. |
| `fork-input` | A transaction spending the provider's original coin displaces the funding transaction and five descendants. | Identify the competing txid and stop before either recovery signature. |
| `fork-extend` | The miner adds a block without replacing the recorded close. | Keep the original delay and verify the confirmed 99,500 sat payout. |
| `fork-deep-provider` | The provider input is spent four blocks later than the original funding. | Identify the spend at depth 21. Refuse a later review after the replacement branch grows to 289 blocks. |
| `fork-deep-payer` | The payer input is spent two blocks earlier than the original funding. | Identify the spend at depth 27, before the old funding height. |
| `fork-deep-peer` | The peer's initial commitment confirms five blocks later than the owner's close. | Identify the spend at depth 20 and withhold the sweep. |
| `fork-deep-early` | The peer's initial commitment confirms one block earlier, replacing the recovery decision too. | Check the later saved close as well as the decision. Identify the spend at depth 26. |
| `fork-deep-payout` | The identical signed payout moves three blocks later. | Refuse the displaced payout at depth 22 even though the wallet recognizes the coin. |

Use `--grep fork-deep-` to select the five cases with 24 original confirmations. Each starts with 24 confirmations of the original transaction. The two input cases compare a plain lookup with a review using the original local observation. The plain lookup misses the spend. The review must report the exact input, transaction ID and depth with state `reorged`.

The [owner](../tests/wire/lnd-scb/exit-chain.ts) checks the original decision block, then the recorded close and payout blocks before advancing. At the first displaced block, it checks the inputs of that record and all later saved transactions together. A matching spend at a different height is evidence for the refusal. Even a complete rescan cannot update the saved decision.

In each changed history, a fresh owner must refuse twice, including after another block. The controller compares the journal and wallet reservations byte for byte and counts every signature and publication request. The competing transaction ID must match the one mined. Even when a wallet recognizes the original payout again, the saved block still needs review. No test rewrites the old block hash or clears the reservation.

## Crash tests beyond 288 blocks

Use `--grep fork-resume-` on the paired recovery suite or run these checks from Roux after setup.

```sh
npx mocha --exit tests/unit/lnd-rescan.test.ts
ROUX_LND_DELAY_REGTEST=1 ROUX_LND_EXIT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-exit-regtest.test.ts --grep fork-resume-
```

Each [restart test](../tests/wire/lnd-scb/exit-rescan.ts) starts with 306 confirmations. While the owner, Bitcoin Core and LND are down, the isolated miner replaces 306 blocks with 307. The ordinary review must reject the incomplete history. Fresh owner processes then use a separate scan file. The controller interrupts progress writes before and after commit and checks the original journal, wallet reservations and wallet calls after each attempt.

| Case | What to check |
| --- | --- |
| `fork-resume-provider` | The chain grows by one block during the header walk. Continue from the saved position. Independently run the public monitor in seven batches. Report the provider conflict at depth 304 only after scanning all 308 replacement blocks. |
| `fork-resume-peer` | A competing close appears in the first batch. While the owner is stopped the miner replaces the branch again. Discard the former match and reject the displaced close even though the original signed bytes return. |
| `fork-resume-payout` | The identical sweep moves three blocks later. Interrupt the last batch on either side of its write. A fresh owner must reject the changed payout block even when the wallet sees the original coin. |

## Interrupted history restoration

Run the [eight pruning cases](../tests/wire/lnd-scb/exit-prune.ts) from Roux after setup.

```sh
npx mocha --exit tests/unit/lnd-rescan.test.ts tests/unit/lnd-history.test.ts
ROUX_LND_DELAY_REGTEST=1 ROUX_LND_EXIT_REGTEST=1 npx mocha --exit --forbid-pending tests/wire/lnd-exit-regtest.test.ts --grep fork-prune-
```

All eight tests replace 306 blocks while the original processes are down, add 300 blocks and prune the same Core data directory after LND catches up. In the first two cases the controller retrieves the transaction's block out of order, disconnects the only source, then restores seven consecutive blocks. It kills the owner before and after saving that partial review. It also kills Core and LND after a further block arrives but before the next review. The next owner checks what Core retained and resumes at the first gap.

- `fork-prune-provider` checks the owner and public monitor independently. Both must identify the competing provider input with 603 confirmations after 607 replacement blocks.
- `fork-prune-payout` rejects the displaced payout block even after the same sweep returns with 604 confirmations. The original wallet still sees the 99,500 sat coin.

### A second branch wins during restoration

Use `--grep fork-prune-switch-` for the two [source interruption tests](../tests/wire/lnd-scb/exit-history-switch.ts). Two independent walletless nodes each supply an out-of-order block. The controller then restores seven consecutive blocks and interrupts the owner on both sides of the progress write. The next transfer delivers the eighth block.

- In `fork-prune-switch-provider` the controller holds Core's successful request reply, disconnects both sources and supplies a higher-work branch over the local test RPC. The second branch replaces 327 blocks. A different transaction spends the same provider input three blocks later. The stale reply must fail and the final scan must identify only the new spender at depth 325.
- In `fork-prune-switch-payout` the controller holds the owner's read of the eighth block across a 12-block reorganization. The payout remains on the shared chain. The old batch must fail without changing the progress file. The original payout observation remains displaced even at depth 605.

In both runs the requested block hash stays active. The previous tip does not. With zero peers, a new review rechecks the first eight blocks and stops at the ninth, with no partial result. Neither disconnected ID can request it. A repeated check preserves the cursor. Once one source returns, the owner checks all 608 replacement blocks. The journal and wallet reservations must remain unchanged.

The fixture uses manual pruning on disposable regtest data. Both later forks start above the prune height where Core still has undo data. Only explicit scans can inspect the pruned chain in the owner harness. The signing path still requires the original unpruned setup.

### Changing sources during a stalled request

Use `--grep fork-prune-stall-` for the two [delivery tests](../tests/wire/lnd-scb/exit-history-stall.ts). The controller suspends only the walletless primary archive while its socket stays connected. Both tests first let a delayed block arrive before the owner chooses the backup. The backup must receive no request for that block. Then, after seven verified blocks, the tests exercise two different outcomes for the eighth block.

- In `fork-prune-stall-provider` the test also holds Core's scheduling reply. The backup supplies block 2,131 while the primary is still paused. The delayed acknowledgement and the late block from the primary cannot change the result.
- In `fork-prune-stall-payout` Core acknowledges the request for 2,281. The backup has pruned the same block and disconnects. The first peer's late response reaches the node but Core still cannot read the block. After checking the unchanged scan, the controller explicitly selects the full archive again.

The tests compare peer block traffic with the local block read and check every requested hash and peer at the gap. The scan alone verifies 607 replacement blocks and reports the same outcomes as the first two pruning cases. Neither transfer path signs, publishes or releases a reservation.

### Two processes request the same block

Use `--grep fork-prune-shared-` for the [four process races](../tests/wire/lnd-scb/exit-history-shared.ts). All start after seven verified blocks. Separate requesters share one directory and approval. The controller holds the winner at dispatch until the other reports `busy`. It then kills the winner.

- `fork-prune-shared-provider` pauses the primary archive and forwards the winning request for 2,131 to Core. After the crash, the first approval is stale and a fresh review sees the request in flight. The original peer delivers after resuming. The backup receives no request.
- `fork-prune-shared-payout` gives the two requesters different sources. The winner stops before the controller forwards anything. Core and LND restart. The archives connect in reverse order. The old selection cannot send a request to the newly assigned peer. The controller reviews the new session and explicitly requests 2,281 once.

Run just the directory recovery pair with `--grep fork-prune-shared-restore-`.

- `fork-prune-shared-restore-provider` moves the directory away while the winning process holds the request lock. Repair reports `busy`. After the winner dies, recovery keeps its attempt ID. The original block arrives without a second request.
- `fork-prune-shared-restore-payout` rolls the working record back in place and later substitutes a byte-identical copy of the latest directory. Both stop the request. After repair the previous selection fails even on the original connection. After Core restarts, a fresh choice restores the block.

All four runs require identical scan bytes throughout contention and a complete 607-block review. The controller keeps Core fixed for each worker's IPC session. The [transport tests](../tests/unit/lnd-shared-history.test.ts) separately check socket reuse and rejection on disconnect.

## Remaining limits

Regtest only. The experiment relies on trusted local nodes, an intact LND database and a shared funding ledger. The recovery races also require one shared wallet reservation file. It cannot guarantee an active link, eventual confirmation or recovery after data loss. The fork tests use a second isolated miner. They do not model public mining competition, live relay policy, unbounded outages, publication by independent relays, a channel that has updated, wallet replacement during an attempt, ledger rollback, host failure or safe release of a reserved coin. A third-party payer with only a node URI still lacks the owner's authenticated local view.
