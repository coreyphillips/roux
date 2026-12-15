# Can a Lightning to Bitcoin swap finish with the browser closed?

**Research only. Keep the current reverse swap for LND and external QR payments.** A provider could finish a pre-signed Bitcoin payout while the browser is closed. The experiment found a timing risk that prevents offering this safely to arbitrary Lightning wallets.

## What would change

Today Roux generates the payment preimage. The provider holds the Lightning payment and funds the swap. Roux waits for confirmed funding, then publishes a claim revealing the preimage. The provider can settle as soon as it verifies that claim in the mempool. Revealing the preimage against replaceable funding could leave the payer without bitcoin.

[Fast-Forward Offline Receive](https://github.com/coreyphillips/ffor/blob/ec77c7f44453b2d7b0124dccbeee946f5ae37fda/ffor-offline-receive.md) (FFOR v0.9.4, Variant D, §§7.5.6 and 9.5) commits a fixed voucher in an existing Lightning channel before payment. The settlement peer controls the preimage. Roux Web has no such channel. A Bitcoin output could play a similar role in a separate protocol.

1. The provider chooses a fresh preimage and funds a contract binding its hash to the browser's claim key and a delayed provider refund. Roux verifies the confirmed, unspent output, amount, invoice, fees and deadlines before displaying the invoice. The confirmation wait moves to setup.
2. Roux signs the claim with `SIGHASH_ALL`, fixing the funding outpoint, destination and amount. It saves recovery data and waits for the provider to acknowledge storing the incomplete claim before payment. Giving the browser the preimage now would let it claim without paying.
3. Once payment arrives, the provider settles Lightning and inserts the preimage into the claim witness to broadcast the payout. This cooperative path needs no additional user service. Lightning success alone does not establish that the payout was broadcast or confirmed.

## Why the payment deadline matters

[BOLT 11](https://github.com/lightning/bolts/blob/master/11-payment-encoding.md#tagged-fields) gives the invoice a lifetime in seconds and the last Lightning payment contract (HTLC) a **minimum** expiry delta in blocks. [BOLT 7](https://github.com/lightning/bolts/blob/master/07-routing-gossip.md#recommendations-for-routing) allows the payer to add a privacy offset.

At block 1,000, a 600-second invoice with a 40-block minimum permits final expiries of 1,060 and 1,168. A refund locked to height 1,144 can confirm at 1,145. In the second case a dishonest provider could refund the bitcoin and still settle Lightning. Hiding the QR at expiry cannot stop a payment already in flight.

The payer would need to enforce a latest expiry on every part and retry, leaving enough time to obtain the receipt, recover, broadcast and confirm before the refund. Roux cannot verify that from a pasted invoice or a QR scan.

## Recovery and next experiments

A provider could settle and withhold the claim. The user then needs the saved claim key and the correct preimage from the paying wallet or an available receipt witness before the deadline. Wallets vary in receipt export support. BOLT 11 route hints cannot force traffic through a witness. FFOR §§9.6, 12.5 and 13.7 describe these availability and hash reuse limits. A backup alone cannot guarantee indefinite offline recovery.

The [four research tests](../tests/unit/instant-swap-research.test.ts) use real signatures, witness checks and regtest invoices with simulated chain and payment timing. They cover lost funding after a reorg, destination and amount tampering, receipt recovery and the late settlement counterexample. They do not exercise live channels or consensus.

Run `npm run test:unit -- --grep "regtest research"`. Next, test payer-enforced limits and receipt recovery with real regtest nodes, including retries, provider crashes, duplicate hashes, fee spikes and refund races. Measure how much liquidity unpaid reservations tie up. Require independent protocol review before considering a new payment mode.
