/**
 * One reverse swap, from the terms this device verified to its claim.
 *
 *   create (client.ts)   record persisted CREATED or externally PAYING, nothing paid
 *   pay()                record PAYING BEFORE the payer is asked
 *   expectExternalPayment()
 *                        PAYING without a payer: someone else pays the
 *                          invoice, and a verified funding is the proof
 *   tick()               one reconciliation pass; run() loops it:
 *                          track the payment,
 *                          find the funding (provider status hint, verified
 *                            on chain; script scan as fallback),
 *                          FUNDED at the policy's confirmations,
 *                          claim: attempt persisted BEFORE broadcast,
 *                          CLAIM_BROADCAST -> CLAIMED at one confirmation,
 *                            rebroadcast / bump while unconfirmed,
 *                          EXPIRED on the provider's refund or a dead deadline,
 *                          PAYMENT_FAILED when the payment failed with no
 *                            funding on chain
 *
 * Deadline rule: the FIRST claim, the one that discloses the preimage, is
 * made only while the tip is below refundHeight - claimSafetyBlocks. Past
 * that the provider could learn the preimage from our claim, settle the
 * Lightning side, and still take the output with a refund that confirms
 * first: principal at risk, not fees. So a swap that has not disclosed by
 * then does not claim; the provider refunds, the hold fails back, nothing
 * is lost. A claim already out is followed and bumped regardless, since
 * the preimage is public once it left.
 *
 * Confirmation rule: the floor (minFundingConfirmations, at least 1) is
 * judged against the chain at the moment of the first claim, never from
 * the stored FUNDED state: a funding that fell back into the mempool
 * demotes the swap to PAYING until it confirms again.
 */

import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { message, swaps } from 'beignet/lightning';
import { RouxLog } from '../types';
import { IPeerLink } from '../link/types';
import { exchange } from '../link/exchange';
import { ReverseSwapStore } from './store';
import { verifySpentFunding } from './funding';
import { claimFeeForRate, bumpedFeeRate, replacementFloor } from './fees';
import { inlineReverseSwapSecrets, reverseSwapSecrets } from './secrets';
import { isClaimWitness, isRefundWitness, verifyFundingOutput } from './verify';
import {
	IReverseSwapChange,
	IReverseSwapClaimAttempt,
	IReverseSwapRecord,
	ISwapChain,
	ISwapClientPolicy,
	ISwapLightningPayer,
	ISwapPaymentStatus,
	ISwapSecretProvider,
	SwapError,
	isTerminalReverseSwapState
} from './types';

export interface IReverseSwapDeps {
	link: IPeerLink;
	payer?: ISwapLightningPayer;
	chain: ISwapChain;
	store: ReverseSwapStore;
	policy: ISwapClientPolicy;
	log: RouxLog;
	/** Derives the claim key and preimage when the record does not hold them. */
	secrets?: ISwapSecretProvider;
	/** Told after every persisted state change. */
	notify?: (change: IReverseSwapChange) => void;
}

export interface IReverseSwapStatus {
	record: IReverseSwapRecord;
	height: number;
	blocksToRefund: number;
	fundingConfirmations: number | null;
	claimConfirmations: number | null;
}

export class ReverseSwap {
	private rec: IReverseSwapRecord;
	private lastStatusPollAt = 0;
	private settlementCheck?: AbortController;
	private checkedHistory = false;
	private stopped = false;
	private running: Promise<IReverseSwapRecord> | null = null;
	private ticking: Promise<void> | null = null;
	private paying: Promise<ISwapPaymentStatus> | null = null;
	private externalHandoff: { done: Promise<void>; cancel(): void } | null =
		null;
	private claiming: Promise<string> | null = null;

	constructor(
		record: IReverseSwapRecord,
		private readonly deps: IReverseSwapDeps
	) {
		this.rec = record;
	}

	record(): Readonly<IReverseSwapRecord> {
		return structuredClone(this.rec);
	}

	get swapIdHex(): string {
		return this.rec.swapIdHex;
	}

	get state(): IReverseSwapRecord['state'] {
		return this.rec.state;
	}

	private payer(): ISwapLightningPayer {
		if (this.rec.payment?.external)
			throw new SwapError('this swap is paid externally', 'state');
		if (!this.deps.payer)
			throw new SwapError(
				'this swap requires a Lightning payer',
				'not_configured'
			);
		return this.deps.payer;
	}

	private persist(patch: Partial<IReverseSwapRecord>): void {
		const previous = this.rec;
		const from = previous.state;
		const seen = this.rec.payment?.fundingSeen;
		// Once a deposit was seen, losing the outpoint to a reorg must
		// never make an external invoice look payable again.
		if (
			this.rec.payment?.external &&
			!seen &&
			(patch.funding || this.rec.funding)
		) {
			patch.payment = {
				...this.rec.payment,
				...patch.payment,
				fundingSeen: true
			};
		}
		this.rec = this.deps.store.update(this.rec, patch);
		if (this.rec.state !== 'CLAIM_BROADCAST' || !this.rec.funding) {
			this.settlementCheck?.abort();
		}
		if (
			this.deps.notify &&
			(this.rec.state !== from ||
				this.rec.payment?.fundingSeen !== seen ||
				previous.payment?.preimageHex !== this.rec.payment?.preimageHex ||
				previous.providerSettlement?.claimTxidHex !==
					this.rec.providerSettlement?.claimTxidHex ||
				previous.claim?.attempts.at(-1)?.broadcastAt !==
					this.rec.claim?.attempts.at(-1)?.broadcastAt ||
				(this.rec.payment?.external &&
					(previous.funding?.confirmedHeight !==
						this.rec.funding?.confirmedHeight ||
						previous.lastError !== this.rec.lastError)))
		) {
			try {
				this.deps.notify({
					swapIdHex: this.rec.swapIdHex,
					from,
					to: this.rec.state,
					record: this.record()
				});
			} catch (err) {
				this.deps.log('swap_listener_failed', {
					swapId: this.rec.swapIdHex,
					error: String(err)
				});
			}
		}
	}

	private htlc(): swaps.ISwapHtlc {
		return {
			paymentHash: Buffer.from(this.rec.paymentHashHex, 'hex'),
			claimPublicKey: Buffer.from(this.rec.claimPubkeyHex, 'hex'),
			refundPublicKey: Buffer.from(this.rec.refundPubkeyHex, 'hex'),
			refundHeight: this.rec.refundHeight
		};
	}

	async status(): Promise<IReverseSwapStatus> {
		const height = await this.deps.chain.currentHeight();
		const funding = this.rec.funding
			? await this.deps.chain.getOutput(
					this.rec.funding.txidHex,
					this.rec.funding.vout
			  )
			: null;
		const claim = this.rec.claim;
		const latest =
			claim?.attempts.find((a) => a.txidHex === claim.confirmedTxidHex) ??
			claim?.attempts[claim.attempts.length - 1];
		return {
			record: this.record(),
			height,
			blocksToRefund: this.rec.refundHeight - height,
			fundingConfirmations: funding ? funding.confirmations : null,
			claimConfirmations: latest
				? await this.deps.chain.confirmations(
						latest.txidHex,
						latest.broadcastHeight
				  )
				: null
		};
	}

	/**
	 * Fire the payment. The PAYING record is written BEFORE the payer is
	 * asked, so a crash between the two leaves a record that says "check the
	 * node", never a payment the record knows nothing about.
	 */
	pay(opts: { maxFeeSat?: bigint } = {}): Promise<ISwapPaymentStatus> {
		if (this.externalHandoff)
			throw new SwapError(
				'this swap is being handed to an external payer',
				'state'
			);
		if (this.paying) return this.paying;
		if (this.rec.secrets === undefined) {
			inlineReverseSwapSecrets(this.rec);
			return this.payVerified(opts);
		}
		// Check the wallet before paying a hold invoice we must be able to claim.
		this.paying = reverseSwapSecrets(this.rec, this.deps.secrets).then(
			() => {
				this.paying = null;
				if (this.stopped) throw new SwapError('swap is stopped', 'state');
				return this.payVerified(opts);
			},
			(err) => {
				this.paying = null;
				throw err;
			}
		);
		return this.paying;
	}

	private payVerified(opts: {
		maxFeeSat?: bigint;
	}): Promise<ISwapPaymentStatus> {
		if (this.paying) return this.paying;
		if (this.rec.state !== 'CREATED' && this.rec.state !== 'PAYING') {
			throw new SwapError(`cannot pay a swap in ${this.rec.state}`, 'state');
		}
		const payer = this.payer();
		if (Date.now() >= this.rec.invoiceExpiresAt * 1000) {
			throw new SwapError('the swap invoice has expired', 'deadline');
		}
		if (
			opts.maxFeeSat !== undefined &&
			(typeof opts.maxFeeSat !== 'bigint' || opts.maxFeeSat < 0n)
		) {
			throw new SwapError('maxFeeSat must be a non-negative bigint', 'fee');
		}
		const invoiceSat = BigInt(this.rec.invoiceAmountMsat) / 1000n;
		const ppmFee =
			(invoiceSat * BigInt(this.deps.policy.maxLightningFeePpm)) / 1_000_000n;
		const maxFeeSat =
			opts.maxFeeSat ??
			(ppmFee > this.deps.policy.minLightningFeeSat
				? ppmFee
				: this.deps.policy.minLightningFeeSat);
		if (this.rec.state === 'CREATED') {
			this.persist({
				state: 'PAYING',
				payment: { startedAt: Date.now(), status: 'pending' }
			});
			// A synchronous state listener may already have started the payment.
			if (this.paying) return this.paying;
		}
		this.deps.log('swap_paying', {
			swapId: this.rec.swapIdHex,
			maxFeeSat: maxFeeSat.toString()
		});
		this.paying = payer
			.payInvoice(this.rec.bolt11, {
				maxFeeSat,
				timeoutSeconds: this.deps.policy.paymentTimeoutSeconds
			})
			.then(
				(status) => {
					this.recordPayment(status);
					return status;
				},
				(err) => {
					// The node lost the call, not necessarily the payment:
					// trackPayment decides on the next tick.
					this.deps.log('swap_pay_call_failed', {
						swapId: this.rec.swapIdHex,
						error: err instanceof Error ? err.message : String(err)
					});
					return { status: 'unknown' as const };
				}
			);
		return this.paying;
	}

	/**
	 * Verify that this wallet can claim, then mark the invoice for payment
	 * by another wallet or node. Await this before handing out the invoice.
	 * Inline records are verified and marked synchronously. With an external
	 * payer the swap follows the chain for proof of funding.
	 */
	expectExternalPayment(): Promise<void> {
		if (this.externalHandoff) return this.externalHandoff.done;
		if (
			this.running ||
			this.paying ||
			this.rec.state !== 'CREATED' ||
			this.stopped
		) {
			throw new SwapError(
				`cannot hand a swap in ${this.rec.state} to an external payer`,
				'state'
			);
		}
		if (this.rec.secrets === undefined) {
			inlineReverseSwapSecrets(this.rec);
			this.markExternalPayment();
			return Promise.resolve();
		}
		const controller = new AbortController();
		const stopped = new Promise<never>((_, reject) => {
			controller.signal.addEventListener(
				'abort',
				() => reject(controller.signal.reason),
				{ once: true }
			);
		});
		const done: Promise<void> = Promise.race([
			reverseSwapSecrets(this.rec, this.deps.secrets),
			stopped
		])
			.then(() => {
				controller.signal.throwIfAborted();
				this.markExternalPayment();
			})
			.finally(() => {
				if (this.externalHandoff?.done === done) this.externalHandoff = null;
			});
		this.externalHandoff = {
			done,
			cancel: () =>
				controller.abort(
					new SwapError('external payment handoff was stopped', 'state')
				)
		};
		return done;
	}

	private markExternalPayment(): void {
		if (this.rec.state !== 'CREATED')
			throw new SwapError(
				`cannot hand a swap in ${this.rec.state} to an external payer`,
				'state'
			);
		if (Date.now() >= this.rec.invoiceExpiresAt * 1000)
			throw new SwapError('the swap invoice has expired', 'deadline');
		this.persist({
			state: 'PAYING',
			payment: { startedAt: Date.now(), status: 'pending', external: true }
		});
	}

	/** After a restart: the node already knows this payment (resume). */
	adoptPayment(status: ISwapPaymentStatus): void {
		if (this.rec.state === 'CREATED') {
			this.persist({
				state: 'PAYING',
				payment: { startedAt: this.rec.createdAt, status: 'pending' }
			});
		}
		this.recordPayment(status);
	}

	/** After a restart: an unpaid swap whose refund height has passed. */
	markExpired(): void {
		if (!isTerminalReverseSwapState(this.rec.state)) {
			this.persist({ state: 'EXPIRED' });
		}
	}

	/** Ask the node about the payment while it is not yet terminal. */
	private async refreshPayment(): Promise<void> {
		const known = this.rec.payment?.status;
		if (this.rec.payment?.preimageHex || known === 'failed') return;
		if (this.rec.state === 'CREATED' || this.rec.payment?.external) return;
		try {
			const status = await this.payer().trackPayment(
				Buffer.from(this.rec.paymentHashHex, 'hex')
			);
			this.recordPayment(status);
		} catch (err) {
			this.deps.log('swap_track_failed', {
				swapId: this.rec.swapIdHex,
				error: String(err)
			});
		}
	}

	private recordPayment(status: ISwapPaymentStatus): void {
		// An older trackPayment result can arrive after payInvoice delivered a receipt.
		if (
			status.status === 'unknown' ||
			this.rec.payment?.external ||
			this.rec.payment?.preimageHex
		)
			return;
		const current = this.rec.payment ?? {
			startedAt: Date.now(),
			status: 'pending' as const
		};
		const receipt =
			status.status === 'succeeded' &&
			Buffer.isBuffer(status.preimage) &&
			status.preimage.length === 32 &&
			crypto.createHash('sha256').update(status.preimage).digest('hex') ===
				this.rec.paymentHashHex
				? status.preimage.toString('hex')
				: undefined;
		if (status.status === 'succeeded' && status.preimage && !receipt) return;
		if (current.status === 'succeeded' && !receipt) return;
		this.persist({
			payment: {
				...current,
				status: status.status,
				preimageHex: receipt ?? current.preimageHex,
				failureReason: receipt
					? undefined
					: status.failureReason ?? current.failureReason
			}
		});
	}

	/** One reconciliation pass. Deterministic; run() loops it on timers. */
	tick(): Promise<void> {
		if (this.ticking) return this.ticking;
		this.ticking = this.tickOnce()
			.then(() => this.checkProviderSettlement())
			.finally(() => {
				this.ticking = null;
			});
		return this.ticking;
	}

	private async tickOnce(): Promise<void> {
		if (isTerminalReverseSwapState(this.rec.state)) return;
		const tip = await this.deps.chain.currentHeight();

		await this.refreshPayment();

		const discovery = this.rec.funding
			? undefined
			: await this.discoverFunding(tip);
		if (this.rec.funding) await this.checkFunding(tip);

		if (this.rec.state === 'FUNDED') {
			if (this.pastClaimDeadline(tip)) {
				this.recordClaimDeadline(tip);
				return;
			}
			await this.claim();
			return;
		}
		if (this.rec.state === 'CLAIM_BROADCAST') {
			await this.followClaim(tip);
			return;
		}
		if (this.rec.state === 'PAYING' && !this.rec.funding) {
			const payment = this.rec.payment?.status ?? 'pending';
			if (payment === 'failed') {
				this.persist({ state: 'PAYMENT_FAILED' });
				this.deps.log('swap_payment_failed', {
					swapId: this.rec.swapIdHex,
					reason: this.rec.payment?.failureReason
				});
				return;
			}
			// An external payment has no node to report it. Require a clear
			// scan after the deadline, including after a reorg. A backup can
			// predate a claim whose bytes are temporarily unavailable.
			if (
				tip > this.rec.refundHeight &&
				(this.rec.payment?.external
					? discovery === 'empty'
					: payment !== 'pending')
			) {
				this.persist({ state: 'EXPIRED' });
				this.deps.log('swap_expired', { swapId: this.rec.swapIdHex });
			}
		}
	}

	/**
	 * External payers have no wallet RPC. Ask the authenticated peer for a
	 * report without holding up confirmation checks, fee bumps or shutdown.
	 * CLAIMED alone means the provider knows the secret, not that it released
	 * the hold. Even SETTLED is advisory and cannot advance the Bitcoin state.
	 */
	private checkProviderSettlement(): void {
		const { funding, payment, providerSettlement, state } = this.rec;
		if (
			this.stopped ||
			this.settlementCheck ||
			providerSettlement ||
			!payment?.external ||
			state !== 'CLAIM_BROADCAST' ||
			!funding ||
			!this.claimPublished() ||
			!this.deps.link.isPeerConnected(this.rec.providerNodeIdHex)
		)
			return;

		const check = new AbortController();
		this.settlementCheck = check;
		void this.pollStatus(check.signal)
			.then((status) => {
				const txid = status?.resolutionTxid?.toString('hex');
				if (
					check.signal.aborted ||
					this.rec.state !== 'CLAIM_BROADCAST' ||
					this.rec.funding?.txidHex !== funding.txidHex ||
					this.rec.funding.vout !== funding.vout ||
					!status?.found ||
					status.state !== swaps.SwapWireState.SETTLED ||
					status.resolutionKind !== swaps.SwapWireResolutionKind.CLAIM ||
					!txid ||
					status.fundingTxid?.toString('hex') !== funding.txidHex ||
					status.fundingVout !== funding.vout ||
					!this.rec.claim?.attempts.some(
						(a) => a.txidHex === txid && a.broadcastAt !== undefined
					)
				)
					return;
				this.persist({
					providerSettlement: { claimTxidHex: txid, reportedAt: Date.now() }
				});
			})
			.catch(() =>
				this.deps.log('swap_settlement_check_failed', {
					swapId: this.swapIdHex
				})
			)
			.finally(() => {
				if (this.settlementCheck === check) this.settlementCheck = undefined;
			});
	}

	private async pollStatus(
		signal?: AbortSignal
	): Promise<swaps.ISwapStatus | null> {
		const now = Date.now();
		if (now - this.lastStatusPollAt < this.deps.policy.statusPollMs)
			return null;
		this.lastStatusPollAt = now;
		const requestId = crypto.randomBytes(8);
		try {
			const reply = await exchange(this.deps.link, {
				signal,
				peerHex: this.rec.providerNodeIdHex,
				requestSubtype: message.BeignetCustomSubtype.SWAP_STATUS_REQUEST,
				requestPayload: swaps.encodeSwapStatusRequest({
					requestId,
					swapId: Buffer.from(this.rec.swapIdHex, 'hex')
				}),
				replySubtype: message.BeignetCustomSubtype.SWAP_STATUS,
				requestId,
				decode: swaps.decodeSwapStatus,
				timeoutMs: this.deps.policy.replyTimeoutMs,
				timeoutMessage: 'provider did not answer the status request'
			});
			return reply.swapId.toString('hex') === this.swapIdHex ? reply : null;
		} catch (err) {
			if (signal?.aborted) return null;
			this.deps.log('swap_status_poll_failed', {
				swapId: this.rec.swapIdHex,
				error: String(err)
			});
			return null;
		}
	}

	private async discoverFunding(
		tip: number
	): Promise<'empty' | 'unavailable' | 'adopted'> {
		const outputScript = Buffer.from(this.rec.htlcOutputScriptHex, 'hex');
		const status = await this.pollStatus();
		let hinted;
		if (
			status?.found &&
			status.fundingTxid !== undefined &&
			status.fundingVout !== undefined
		) {
			if (status.resolutionTxid && !this.rec.resolution) {
				// The provider says it is resolved; the chain check below decides.
				this.deps.log('swap_provider_reports_resolution', {
					swapId: this.rec.swapIdHex,
					kind: status.resolutionKind
				});
			}
			hinted = await this.adoptFunding(tip, outputScript, {
				txidHex: status.fundingTxid.toString('hex'),
				vout: status.fundingVout,
				rawHint: status.fundingTx,
				height: status.fundingHeight
			});
			if (hinted === 'adopted') return hinted;
		}
		// A pre-payment backup has no outpoint. On the first pass include
		// already spent outputs, even if the provider cannot be reached.
		const chain = this.deps.chain;
		const candidates =
			this.rec.payment?.external &&
			(!this.checkedHistory ||
				!chain.findOutputs ||
				tip > this.rec.refundHeight) &&
			chain.findFundingHistory
				? await chain.findFundingHistory(outputScript)
				: (await chain.findOutputs?.(outputScript)) ?? [];
		let unavailable = false;
		for (const candidate of candidates) {
			const result =
				hinted &&
				candidate.txidHex === status?.fundingTxid?.toString('hex') &&
				candidate.vout === status.fundingVout
					? hinted
					: await this.adoptFunding(tip, outputScript, candidate);
			if (result === 'adopted') return result;
			// Only an independent chain candidate can defer expiry, never
			// an unverifiable provider hint or a mismatched contract.
			if (
				result === 'unavailable' &&
				candidate.valueSat >= BigInt(this.rec.onchainAmountSat)
			)
				unavailable = true;
		}
		// A history entry can precede the raw transaction or spender at
		// the chain source. Keep checking it until it can be verified.
		this.checkedHistory = !unavailable;
		return unavailable ? 'unavailable' : 'empty';
	}

	private async adoptFunding(
		tip: number,
		outputScript: Buffer,
		c: { txidHex: string; vout: number; rawHint?: Buffer; height?: number }
	): Promise<'adopted' | 'unavailable' | 'rejected'> {
		const output = await this.deps.chain.getOutput(c.txidHex, c.vout);
		let raw = await this.deps.chain.getTransaction(
			c.txidHex,
			output?.height ?? c.height
		);
		if (!raw && c.rawHint) {
			// The provider's bytes, bound to the txid it named: still checked
			// against the chain's own view of the outpoint below.
			try {
				if (bitcoin.Transaction.fromBuffer(c.rawHint).getId() === c.txidHex)
					raw = c.rawHint;
			} catch {
				/* not a transaction */
			}
		}
		if (!raw) return 'unavailable';
		const candidate = {
			txidHex: c.txidHex,
			tx: bitcoin.Transaction.fromBuffer(raw),
			vout: c.vout,
			outputScript,
			onchainAmountSat: BigInt(this.rec.onchainAmountSat)
		};
		const verdict = verifyFundingOutput({ ...candidate, output });
		if (!verdict.ok) {
			if (this.rec.payment?.external && verdict.reason === 'spent') {
				const spent = await verifySpentFunding({
					...candidate,
					chain: this.deps.chain
				});
				if (spent === undefined) return 'unavailable';
				if (spent) {
					// checkFunding will classify the actual spend. A spent
					// candidate never promotes this swap to FUNDED.
					this.persist({
						funding: {
							txidHex: c.txidHex,
							vout: c.vout,
							valueSat: spent.valueSat.toString(),
							firstSeenHeight: tip
						}
					});
					return 'adopted';
				}
			}
			this.deps.log('swap_funding_rejected', {
				swapId: this.rec.swapIdHex,
				txid: c.txidHex,
				reason: verdict.reason
			});
			return 'rejected';
		}
		// A previous claim may refer to a funding outpoint lost in a reorg.
		// Retain its txid for reconciliation and build against the verified
		// replacement. Until publication is known, the confirmation floor applies.
		const state = this.rec.claim
			? this.claimPublished()
				? 'FUNDED'
				: 'PAYING'
			: this.rec.state;
		this.persist({
			state,
			funding: {
				txidHex: c.txidHex,
				vout: c.vout,
				valueSat: verdict.valueSat.toString(),
				firstSeenHeight: tip,
				confirmedHeight: verdict.height > 0 ? verdict.height : undefined
			}
		});
		this.deps.log('swap_funding_seen', {
			swapId: this.rec.swapIdHex,
			txid: c.txidHex,
			vout: c.vout,
			confirmations: verdict.confirmations
		});
		return 'adopted';
	}

	private async checkFunding(tip: number): Promise<void> {
		const funding = this.rec.funding!;
		const output = await this.deps.chain.getOutput(
			funding.txidHex,
			funding.vout
		);
		if (!output) {
			// Spent or gone. A spender is a resolution; nothing is a reorg.
			await this.classifyMissingFunding(tip);
			return;
		}
		const confirmedHeight = output.height > 0 ? output.height : undefined;
		if (funding.confirmedHeight !== confirmedHeight) {
			this.persist({ funding: { ...funding, confirmedHeight } });
		}
		const floor = this.deps.policy.minFundingConfirmations;
		if (this.rec.state === 'PAYING' && output.confirmations >= floor) {
			this.persist({ state: 'FUNDED' });
			this.deps.log('swap_funded', {
				swapId: this.rec.swapIdHex,
				height: output.height,
				tip
			});
		} else if (
			this.rec.state === 'FUNDED' &&
			!this.rec.claim &&
			output.confirmations < floor
		) {
			// A stored FUNDED is history: the funding is back in the mempool
			// (a reorg, or a resumed record judged by an earlier chain) and
			// nothing has been disclosed yet, so the floor applies again.
			this.persist({ state: 'PAYING' });
			this.deps.log('swap_funding_demoted', {
				swapId: this.rec.swapIdHex,
				confirmations: output.confirmations,
				floor
			});
		}
	}

	private async classifyMissingFunding(tip: number): Promise<void> {
		const funding = this.rec.funding!;
		const outputScript = Buffer.from(this.rec.htlcOutputScriptHex, 'hex');
		const ours = new Set(
			(this.rec.claim?.attempts ?? []).map((a) => a.txidHex)
		);
		let spender: string | null = null;
		let heightHint: number | undefined;
		if (this.deps.chain.findSpender) {
			spender = await this.deps.chain.findSpender(
				funding.txidHex,
				funding.vout,
				outputScript
			);
		}
		if (!spender) {
			for (const a of this.rec.claim?.attempts ?? []) {
				const confs = await this.deps.chain.confirmations(
					a.txidHex,
					a.broadcastHeight
				);
				if (confs !== null) {
					spender = a.txidHex;
					break;
				}
			}
		}
		if (!spender) {
			const status = await this.pollStatus();
			if (status?.found && status.resolutionTxid) {
				spender = status.resolutionTxid.toString('hex');
				heightHint = status.resolutionHeight;
			}
		}
		if (!spender) {
			// Our own claim is out and the output is gone, yet no source can
			// name the spender. When the funding itself is still known, the
			// source's scan window may simply not reach the claim's block:
			// that is not evidence of a reorg. Keep the funding and the
			// claim, and ask again next tick. A funding the source no longer
			// has at all is the reorg case below.
			const fundingKnown = await this.deps.chain.getTransaction(
				funding.txidHex,
				funding.confirmedHeight
			);
			if (fundingKnown) {
				this.deps.log('swap_claim_status_unknown', {
					swapId: this.rec.swapIdHex,
					attempts: [...ours]
				});
				return;
			}
		}
		if (spender && ours.has(spender)) {
			const attempt = this.rec.claim!.attempts.find(
				(a) => a.txidHex === spender
			)!;
			const confs = await this.deps.chain.confirmations(
				spender,
				attempt.broadcastHeight
			);
			if (confs !== null && confs >= 1)
				await this.confirmClaim(attempt, tip, confs);
			return;
		}
		if (spender) {
			const raw = await this.deps.chain.getTransaction(spender, heightHint);
			if (!raw) return;
			const tx = bitcoin.Transaction.fromBuffer(raw);
			const input = tx.ins.find(
				(i) =>
					Buffer.from(i.hash).reverse().toString('hex') === funding.txidHex &&
					i.index === funding.vout
			);
			if (!input || tx.getId() !== spender) return;
			const script = swaps.buildSwapHtlc(this.htlc()).witnessScript;
			if (this.rec.payment?.external && isClaimWitness(input.witness, script)) {
				await this.recoverClaim(tx, tip);
				return;
			}
			if (((await this.deps.chain.confirmations(spender, heightHint)) ?? 0) < 1)
				return;
			const kind = isRefundWitness(input.witness, script) ? 'refund' : 'other';
			this.persist({
				state: 'EXPIRED',
				resolution: { kind, txidHex: spender }
			});
			this.deps.log('swap_resolved_by_other', {
				swapId: this.rec.swapIdHex,
				txid: spender,
				kind
			});
			return;
		}
		// No spender anywhere: the funding was reorged away. Wait for it again.
		this.deps.log('swap_funding_reorged', {
			swapId: this.rec.swapIdHex,
			txid: funding.txidHex
		});
		this.persist({
			funding: undefined,
			providerSettlement: undefined,
			state: this.rec.state === 'FUNDED' ? 'PAYING' : this.rec.state
		});
	}

	/** A restored backup may predate a published claim or a later fee bump. */
	private async recoverClaim(
		tx: bitcoin.Transaction,
		tip: number
	): Promise<void> {
		const funding = this.rec.funding!;
		if (
			tx.ins.length !== 1 ||
			tx.outs.length !== 1 ||
			tx.outs[0].script.toString('hex') !== this.rec.destinationScriptHex
		)
			return;
		const raw = await this.deps.chain.getTransaction(
			funding.txidHex,
			funding.confirmedHeight
		);
		if (!raw) return;
		const fundingTransaction = bitcoin.Transaction.fromBuffer(raw);
		// The transaction id does not commit to the witness. Verify the
		// signature and preimage before treating any claim as published.
		if (
			fundingTransaction.getId() !== funding.txidHex ||
			!swaps.extractSwapPreimage(tx, {
				htlc: this.htlc(),
				fundingTransaction,
				outputIndex: funding.vout
			})
		)
			return;
		const fee =
			BigInt(fundingTransaction.outs[funding.vout].value) -
			BigInt(tx.outs[0].value);
		if (fee < 0n) return;
		const now = Date.now();
		const attempt = {
			txidHex: tx.getId(),
			rawHex: tx.toHex(),
			feeSat: fee.toString(),
			feeRateSatPerVb: Number(fee) / tx.virtualSize(),
			builtAt: now,
			broadcastAt: now,
			broadcastHeight: tip
		};
		this.persist({
			state: 'CLAIM_BROADCAST',
			claim: { attempts: [...(this.rec.claim?.attempts ?? []), attempt] }
		});
	}

	private claimPublished(): boolean {
		return (
			this.rec.claim?.attempts.some((a) => a.broadcastAt !== undefined) ?? false
		);
	}

	private pastClaimDeadline(tip: number): boolean {
		return (
			!this.claimPublished() &&
			tip >= this.rec.refundHeight - this.deps.policy.claimSafetyBlocks
		);
	}

	private recordClaimDeadline(tip: number): void {
		if (this.rec.claimDeadlinePassedAt) return;
		this.persist({ claimDeadlinePassedAt: Date.now() });
		this.deps.log('swap_claim_deadline_passed', {
			swapId: this.rec.swapIdHex,
			tip,
			refundHeight: this.rec.refundHeight
		});
	}

	/**
	 * Build, persist, then broadcast a claim of the funded output. The
	 * first claim is refused past the deadline and below the confirmation
	 * floor, both judged against the chain now, not the stored state.
	 */
	claim(opts: { feeRateSatPerVb?: number } = {}): Promise<string> {
		if (this.claiming) return this.claiming;
		this.claiming = this.claimOnce(opts).finally(() => {
			this.claiming = null;
		});
		return this.claiming;
	}

	private async claimOnce(opts: { feeRateSatPerVb?: number }): Promise<string> {
		if (this.rec.state !== 'FUNDED' && this.rec.state !== 'CLAIM_BROADCAST') {
			throw new SwapError(`cannot claim a swap in ${this.rec.state}`, 'state');
		}
		const funding = this.rec.funding;
		if (!funding) {
			throw new SwapError('no funding is recorded for this swap', 'state');
		}
		// Preparation first: the funding bytes, the fee estimate, the secrets
		// and the signed claim. Every one of these awaits a backend, and the
		// world moves while they do.
		const raw = await this.deps.chain.getTransaction(
			funding.txidHex,
			funding.confirmedHeight
		);
		if (!raw)
			throw new SwapError(
				'funding transaction is not available',
				'funding_invalid'
			);
		const rate =
			opts.feeRateSatPerVb ??
			(await this.deps.chain.estimateFeeRateSatPerVb?.(2)) ??
			this.deps.policy.defaultFeeRateSatPerVb;
		const build = await this.claimBuilder(raw, funding.vout);
		const built = claimFeeForRate(build, rate, this.deps.policy);
		const tip = await this.checkClaimWindow(raw, funding);
		const rawHex = built.tx.toHex();
		const attempt = {
			txidHex: built.tx.getId(),
			rawHex: this.rec.secrets === undefined ? rawHex : undefined,
			feeSat: built.feeSat.toString(),
			feeRateSatPerVb: built.feeRateSatPerVb,
			builtAt: Date.now()
		};
		const previous = this.rec.claim?.attempts ?? [];
		this.persist({
			state: 'CLAIM_BROADCAST',
			claim: {
				attempts:
					previous.at(-1)?.txidHex === attempt.txidHex
						? previous
						: [...previous, attempt]
			}
		});
		await this.broadcastLatest(tip, rawHex);
		return attempt.txidHex;
	}

	private async claimBuilder(
		raw: Buffer,
		outputIndex: number
	): Promise<(fee: bigint) => bitcoin.Transaction> {
		const htlc = this.htlc();
		const fundingTransaction = bitcoin.Transaction.fromBuffer(raw);
		const destinationScript = Buffer.from(this.rec.destinationScriptHex, 'hex');
		const { privateKey, preimage } = await reverseSwapSecrets(
			this.rec,
			this.deps.secrets
		);
		return (feeSatoshis) =>
			swaps.buildSwapClaimTx({
				htlc,
				fundingTransaction,
				outputIndex,
				destinationScript,
				feeSatoshis,
				privateKey,
				preimage
			});
	}

	/** A prepared attempt may have never reached a node. Recheck before its first disclosure. */
	private async checkClaimWindow(
		raw: Buffer,
		funding: NonNullable<IReverseSwapRecord['funding']>
	): Promise<number> {
		if (!this.claimPublished()) {
			const output = await this.deps.chain.getOutput(
				funding.txidHex,
				funding.vout
			);
			const verdict = verifyFundingOutput({
				txidHex: funding.txidHex,
				tx: bitcoin.Transaction.fromBuffer(raw),
				vout: funding.vout,
				outputScript: Buffer.from(this.rec.htlcOutputScriptHex, 'hex'),
				onchainAmountSat: BigInt(this.rec.onchainAmountSat),
				output
			});
			if (!verdict.ok || !output) {
				throw new SwapError(
					`funding output is not claimable: ${
						verdict.ok ? 'gone' : verdict.reason
					}`,
					'funding_invalid'
				);
			}
			if (output.confirmations < this.deps.policy.minFundingConfirmations) {
				if (!this.rec.claim)
					this.persist({
						state: 'PAYING',
						funding: { ...funding, confirmedHeight: undefined }
					});
				this.deps.log('swap_funding_demoted', {
					swapId: this.rec.swapIdHex,
					confirmations: output.confirmations,
					floor: this.deps.policy.minFundingConfirmations
				});
				throw new SwapError(
					'funding is below the confirmation floor',
					'funding_unconfirmed'
				);
			}
		}
		const tip = await this.deps.chain.currentHeight();
		if (this.pastClaimDeadline(tip)) {
			this.recordClaimDeadline(tip);
			throw new SwapError(
				`claim deadline passed: tip ${tip}, refund height ${this.rec.refundHeight}`,
				'deadline'
			);
		}
		return tip;
	}

	private async broadcastLatest(
		tip: number,
		preparedHex?: string
	): Promise<void> {
		const latest = this.rec.claim!.attempts.at(-1)!;
		let rawHex = preparedHex ?? latest.rawHex;
		if (!preparedHex && (!rawHex || !this.claimPublished())) {
			const funding = this.rec.funding;
			if (!funding) return;
			const raw = await this.deps.chain.getTransaction(
				funding.txidHex,
				funding.confirmedHeight
			);
			if (!raw) return;
			if (!rawHex) {
				// Use the journaled fee to recover the exact transaction across restarts.
				const build = await this.claimBuilder(raw, funding.vout);
				const tx = build(BigInt(latest.feeSat));
				if (tx.getId() !== latest.txidHex) {
					throw new SwapError(
						'reconstructed claim does not match its recorded txid',
						'storage'
					);
				}
				rawHex = tx.toHex();
			}
			tip = await this.checkClaimWindow(raw, funding);
		}
		if (!rawHex) return;
		try {
			if ((await this.deps.chain.broadcast(rawHex)) !== latest.txidHex) {
				throw new Error('chain backend returned a different txid');
			}
		} catch (err) {
			// Some backends include the full unbroadcast request in an error.
			const reason =
				this.rec.secrets !== undefined
					? 'claim broadcast failed'
					: err instanceof Error
					? err.message
					: String(err);
			this.persist({ lastError: reason });
			this.deps.log('swap_claim_broadcast_failed', {
				swapId: this.rec.swapIdHex,
				error: reason
			});
			return;
		}
		this.markBroadcast(latest.txidHex, tip, rawHex);
		this.deps.log('swap_claim_broadcast', {
			swapId: this.rec.swapIdHex,
			txid: latest.txidHex,
			feeSat: latest.feeSat
		});
	}

	private markBroadcast(txid: string, tip: number, rawHex?: string): void {
		const claim = this.rec.claim!;
		const attempts = claim.attempts.map((a) =>
			a.txidHex === txid
				? {
						...a,
						rawHex: a.rawHex ?? rawHex,
						broadcastAt: a.broadcastAt ?? Date.now(),
						broadcastHeight: a.broadcastHeight ?? tip
				  }
				: a
		);
		this.persist({ claim: { ...claim, attempts }, lastError: undefined });
	}

	private async confirmClaim(
		attempt: IReverseSwapClaimAttempt,
		tip: number,
		depth: number
	): Promise<void> {
		// A block can arrive between the tip and depth reads in either order.
		// Only derive the claim height from a depth measured at a stable tip.
		const { chain } = this.deps;
		const { txidHex, broadcastHeight } = attempt;
		const current = await chain.currentHeight();
		if (current !== tip) {
			const fresh = await chain.confirmations(txidHex, broadcastHeight);
			if (
				fresh === null ||
				fresh < 1 ||
				(await chain.currentHeight()) !== current
			)
				return;
			depth = fresh;
		}
		this.persist({
			state: 'CLAIMED',
			claim: {
				...this.rec.claim!,
				confirmedTxidHex: txidHex,
				confirmedHeight: current - depth + 1
			},
			resolution: { kind: 'claim', txidHex }
		});
		this.deps.log('swap_claimed', { swapId: this.swapIdHex, txid: txidHex });
	}

	private async followClaim(tip: number): Promise<void> {
		const attempts = this.rec.claim?.attempts ?? [];
		let latestSeen = false;
		for (const a of attempts) {
			const confs = await this.deps.chain.confirmations(
				a.txidHex,
				a.broadcastHeight
			);
			latestSeen = confs !== null;
			if (
				confs === 0 &&
				(a.broadcastAt === undefined ||
					(a === attempts.at(-1) && this.rec.lastError))
			) {
				// A node accepted our transaction even though its broadcast reply was lost.
				this.markBroadcast(a.txidHex, tip);
			}
			if (confs !== null && confs >= 1) {
				await this.confirmClaim(a, tip, confs);
				return;
			}
		}
		const latest = this.rec.claim?.attempts.at(-1);
		if (!latest) return;
		if (latest.broadcastAt === undefined) {
			try {
				await this.broadcastLatest(tip);
			} catch (err) {
				// A withheld first disclosure still needs to watch for the provider's refund.
				if (
					!(
						err instanceof SwapError &&
						(err.code === 'funding_unconfirmed' || err.code === 'deadline')
					)
				)
					throw err;
			}
			return;
		}
		const due =
			latest.broadcastHeight !== undefined &&
			tip - latest.broadcastHeight >= this.deps.policy.bumpAfterBlocks;
		if (due) {
			await this.bumpClaim(tip);
			return;
		}
		// Retry dropped transactions, while leaving accepted ones alone.
		if (!latestSeen) await this.broadcastLatest(tip);
	}

	/** Replace the unconfirmed claim with one paying more (BIP 125). */
	async bumpClaim(tip?: number): Promise<string | null> {
		const attempts = this.rec.claim?.attempts ?? [];
		const latest = attempts[attempts.length - 1];
		if (!latest || this.rec.state !== 'CLAIM_BROADCAST') return null;
		const height = tip ?? (await this.deps.chain.currentHeight());
		if (!this.claimPublished()) {
			await this.broadcastLatest(height);
			return null;
		}
		const funding = this.rec.funding;
		if (!funding) return null;
		const raw = await this.deps.chain.getTransaction(
			funding.txidHex,
			funding.confirmedHeight
		);
		if (!raw) return null;
		const rate = bumpedFeeRate(latest.feeRateSatPerVb, this.deps.policy);
		const build = await this.claimBuilder(raw, funding.vout);
		let built;
		try {
			built = claimFeeForRate(build, rate, this.deps.policy);
		} catch (err) {
			this.deps.log('swap_bump_failed', {
				swapId: this.rec.swapIdHex,
				error: String(err)
			});
			return null;
		}
		const floor = replacementFloor(
			BigInt(latest.feeSat),
			built.tx.virtualSize()
		);
		if (built.feeSat < floor) {
			// The cap is reached: keep the bytes out, nothing more to pay.
			await this.broadcastLatest(height);
			return null;
		}
		const rawHex = built.tx.toHex();
		const attempt = {
			rawHex: this.rec.secrets === undefined ? rawHex : undefined,
			txidHex: built.tx.getId(),
			feeSat: built.feeSat.toString(),
			feeRateSatPerVb: built.feeRateSatPerVb,
			builtAt: Date.now()
		};
		this.persist({
			claim: { ...this.rec.claim!, attempts: [...attempts, attempt] }
		});
		await this.broadcastLatest(height, rawHex);
		return attempt.txidHex;
	}

	/** Pay if needed, then loop tick() until the swap is terminal or stop(). */
	run(payOpts: { maxFeeSat?: bigint } = {}): Promise<IReverseSwapRecord> {
		if (this.running) return this.running;
		this.stopped = false;
		let watching = false;
		let changed = false;
		let unwatch: (() => void) | undefined;
		this.running = (async (): Promise<IReverseSwapRecord> => {
			if (this.externalHandoff) {
				try {
					await this.externalHandoff.done;
				} catch (err) {
					if (this.stopped) return this.record();
					throw err;
				}
			} else if (!isTerminalReverseSwapState(this.rec.state)) {
				await reverseSwapSecrets(this.rec, this.deps.secrets);
			}
			if (this.stopped) return this.record();
			if (
				!this.rec.payment?.external &&
				(this.rec.state === 'CREATED' ||
					(this.rec.state === 'PAYING' && !this.paying))
			) {
				const known = await this.payer().trackPayment(
					Buffer.from(this.rec.paymentHashHex, 'hex')
				);
				if (this.stopped) return this.record();
				if (known.status === 'unknown') {
					void this.payVerified(payOpts).catch((error) =>
						this.deps.log('swap_pay_call_failed', {
							swapId: this.swapIdHex,
							error: String(error)
						})
					);
				} else this.adoptPayment(known);
			}
			const { chain } = this.deps;
			if (chain.watchOutput && !isTerminalReverseSwapState(this.rec.state)) {
				// Subscription setup may stall or fail. Never delay polling behind it.
				watching = true;
				const script = Buffer.from(this.rec.htlcOutputScriptHex, 'hex');
				void Promise.resolve()
					.then(() =>
						chain.watchOutput!(script, () => {
							if (!watching || this.stopped) return;
							changed = true;
							this.poke();
						})
					)
					.then((off) => {
						if (watching) unwatch = off;
						else off();
					})
					.catch(() =>
						this.deps.log('swap_watch_failed', { swapId: this.swapIdHex })
					);
			}
			while (!this.stopped && !isTerminalReverseSwapState(this.rec.state)) {
				changed = false;
				try {
					await this.tick();
				} catch (err) {
					this.deps.log('swap_tick_failed', {
						swapId: this.rec.swapIdHex,
						error: String(err)
					});
				}
				if (this.stopped || isTerminalReverseSwapState(this.rec.state)) break;
				// A notification during a read needs one fresh pass.
				if (changed) continue;
				await new Promise<void>((resolve) => {
					const t = setTimeout(resolve, this.deps.policy.chainPollMs);
					this.wake = (): void => {
						clearTimeout(t);
						resolve();
					};
				});
			}
			// The claim may have settled the payment after the last track.
			if (!this.stopped) await this.refreshPayment();
			return this.record();
		})().finally(() => {
			watching = false;
			this.running = null;
			this.wake = null;
			try {
				unwatch?.();
			} catch {
				this.deps.log('swap_unwatch_failed', { swapId: this.swapIdHex });
			}
		});
		return this.running;
	}

	private wake: (() => void) | null = null;

	/** Cut a run() wait short (a test that just mined a block). */
	poke(): void {
		this.wake?.();
	}

	/**
	 * Park the swap: no further ticks, and the promise resolves once the
	 * pass in flight (if any) has finished writing. The record is durable
	 * at every step, so `resume()` after a restart, or `run()` again in
	 * this process, continues from exactly where it stopped. An external
	 * payment handoff waiting on the wallet is cancelled. A payment already
	 * handed to the node keeps going, and a published claim keeps confirming.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.settlementCheck?.abort();
		this.externalHandoff?.cancel();
		this.externalHandoff = null;
		this.wake?.();
		if (this.ticking) await this.ticking.catch(() => undefined);
		if (this.claiming) await this.claiming.catch(() => undefined);
		if (this.running) await this.running.catch(() => undefined);
	}
}
