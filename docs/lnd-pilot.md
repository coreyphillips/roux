# Stock LND self-funding pilot decision

**Hold mainnet. Approved mainnet exposure is 0 sats.** The connected regtest demonstrates that one Bitcoin transaction can fund the two contributions and that the owner can make a payment through the resulting link. It uses a disposable provider, wallet and receiver under a single local controller. None of these drafts adds a mainnet self-funding switch.

## Proposed pilot boundary

Consider one opening for one consenting operator who controls both a dedicated payer wallet and a stock LND receiver. Use one identified provider. Exclude third-party payments, arbitrary peer selection, customer funds and automatic retries. Require separate written authorization for the reviewers, build identifiers, channel terms, maximum wallet debit, fee ceiling, provider exposure, recovery costs and time window. The regtest amounts are examples only.

| Acceptance criterion | Evidence or missing work | Decision |
| --- | --- | --- |
| Show and approve the exact verified transaction | The web test identifies both nodes, input and output, capacity, reserve, debit, miner fee and expiry. It rejects stale decisions. | Passed on regtest |
| Verify the output, link and actual payment separately | One- and six-confirmation runs each paid 1,000 sats in one hop through the new channel with a zero fee. The final local balance was 99,000 sats. | Passed on regtest |
| Operate across separate trust boundaries | The fixture controls both parties. A live adapter needs authenticated offer exchange, independent node and wallet selection, used-wallet key discovery and explicit network binding. | Blocked |
| Retain state across outages | The SDK has durable journals and recovery tests. The web fixture intentionally deletes its nodes and journal. A live service must demonstrate a restart with the exact same wallet, request, reservations and node records. | Blocked |
| Demonstrate owner recovery | Require a rehearsed, independently verified recovery procedure for an active link and a late confirmed opening after cancellation. Never assume a saved commitment is safe to publish. | Blocked |
| Limit permissions and exposure | The disposable controller starts the wallets and can invoke privileged RPCs. Separate approval, signing, monitoring and provider permissions. Enforce caps at the signer. Record the responsible operator and escalation contact. | Blocked |
| Independent review and approval | No independent sign-off on a live candidate is recorded. Require written findings, disposition, retest results and approval of the exact revisions. | Pending |

A channel backup by itself does not demonstrate autonomous recovery. LND's [recovery guide](https://docs.lightning.engineering/lightning-network-tools/lnd/recovery-planning-for-failure) describes contacting former peers to recover funds. Its [macaroon guide](https://docs.lightning.engineering/lightning-network-tools/lnd/macaroons) describes restricting RPC permissions. The local test results do not qualify production custody or operator separation.

## Independent review handoff

An independent reviewer should identify the exact three commit IDs, binary versions, build environment and any conflict of interest. Attach the report to the corresponding draft. Never include credentials, backup contents, wallet keys or signed transaction bytes.

1. **Reproduce the user flow.** Follow the [web steps](https://github.com/coreyphillips/roux-web/blob/feat/channel-funding-preview/docs/channel-regtest.md). Compare the review and receipt with the controller's observations. Repeat with six confirmations. Decline a review before funding and confirm the payer remains unsigned.
2. **Trace approvals and custody.** Review the [funding checks](../src/direct-funding/lnd-self-funding.ts), [journal](../src/direct-funding/lnd-journal.ts), [provider](https://github.com/coreyphillips/beignet/blob/test/external-funding-to-lnd/scripts/regtest-live/lnd-provider.ts) and [local session](https://github.com/coreyphillips/roux-web/blob/feat/channel-funding-preview/regtest/session.ts). Identify which party can sign, publish, release a reservation or authorize the invoice. Confirm that a lost reply leads to reconciliation.
3. **Rehearse recovery.** Use the [regtest cases](lnd-opening.md) for owner interruption, provider interruption, cancellation, late inclusion, conflicting inputs and a displaced observation. Record the wallet and node evidence required to resume. Document any scenario where recovery still depends on a provider or intact local history.
4. **Record the decision.** For each criterion provide the observed result, supporting evidence, owner, any corrective work and an independent retest. The reviewer and operator must separately approve a specific live candidate. Passing this fixture does not approve a live deployment.

## Stop conditions for a future pilot

Stop new openings on changed terms, lost or inconsistent storage, an unavailable signer, a stale chain view, an unexpected fee, an unknown signing or publication result, or a disputed channel state. Keep the original journal, reservations and node records. Assign one operator to reconcile the original outpoints and channel before any further action. Disabling new requests cannot reverse a signed transaction.

The pilot ends after the first opening or the first stop condition. Reconcile the on-chain debit, channel balance, payment and any recovery costs against the approved amounts. Require a written closeout before considering another opening.
