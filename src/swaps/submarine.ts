/**
 * One submarine swap, from the terms this device verified to its settle or
 * its refund.
 *
 *   create (submarine-client.ts)  record persisted CREATED with the refund
 *                                 key (or the id that derives it), nothing
 *                                 funded
 *   fund()                        fundingAttempt persisted BEFORE the funder
 *                                 is asked; the outpoint verified and
 *                                 recorded when it answers
 *   attachFunding()               a funding the host made by hand
 *   tick()                        one reconciliation pass; run() loops it:
 *                                   read the invoice (settled ends it),
 *                                   find the funding (attempt txid, wallet,
 *                                     script scan, provider hint), verified
 *                                     on chain,
 *                                   FUNDING -> FUNDED at the provider's depth,
 *                                   refund at the refund height, gated (below),
 *                                   REFUND_BROADCAST -> REFUNDED at depth,
 *                                     rebroadcast / bump while unconfirmed,
 *                                   CANCELLED when never funded and the
 *                                     window closed
 *
 * The refund gate, judged LAST, against the node as it is at that moment:
 * a refund goes out only when the tip has reached the refund height, the
 * output is still unspent, and the invoice is neither settled nor holding
 * an HTLC. An accepted invoice (an HTLC parked or in flight) blocks the
 * refund with no timeout: the provider may still learn the preimage from a
 * settle, and a refund racing that claim is exactly the loss this client
 * exists to avoid. An invoice the node cannot find blocks it too (fail
 * closed). With an external invoice the chain is the only observer. The
 * operator must check the receiving wallet before authorizing a refund.
 *
 * Settlement is the truth in either form: the invoice settled, or the
 * output spent by the claim branch (which carries the preimage). A claim
 * that lands after our refund went out is still SETTLED, since a settled
 * invoice means we hold the Lightning funds whatever the chain does with
 * the contract.
 */

import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { crypto as bcrypto, message, swaps } from 'beignet/lightning';
import { RouxLog } from '../types';
import { IPeerLink } from '../link/types';
import { exchange } from '../link/exchange';
import { SubmarineSwapStore } from './store';
import { feeForRate, bumpedFeeRate, replacementFloor } from './fees';
import { verifySpentFunding } from './funding';
import { submarineRefundKey } from './secrets';
import {
	assertNativeSegwit,
	isClaimWitness,
	isRefundWitness,
	submarineCltvProblem,
	verifyFundingOutput
} from './verify';
import {
	ISubmarineSwapChange,
	ISubmarineSwapRecord,
	ISubmarineSwapRefundAttempt,
	ISwapChain,
	ISwapClientPolicy,
	ISwapFunder,
	ISwapInvoiceStatus,
	ISwapInvoiceSource,
	ISwapSecretProvider,
	SwapError,
	isTerminalSubmarineSwapState
} from './types';

export interface ISubmarineSwapDeps {
	link: IPeerLink;
	payer?: ISwapInvoiceSource;
	funder?: ISwapFunder;
	chain: ISwapChain;
	store: SubmarineSwapStore;
	policy: ISwapClientPolicy;
	log: RouxLog;
	/** Derives the refund key when the record does not hold it. */
	secrets?: ISwapSecretProvider;
	/** Told after every persisted state change. */
	notify?: (change: ISubmarineSwapChange) => void;
}

export interface ISubmarineSwapStatus {
	record: ISubmarineSwapRecord;
	height: number;
	blocksToRefund: number;
	fundingConfirmations: number | null;
	refundConfirmations: number | null;
	invoice: ISwapInvoiceStatus['state'] | undefined;
}

/** An HTLC is parked or in flight for the invoice. */
function invoiceHoldsHtlc(status: ISwapInvoiceStatus): boolean {
	return (
		status.state === 'accepted' ||
		(status.htlcsInFlight !== undefined && status.htlcsInFlight > 0)
	);
}

/** A refund can recover a short deposit without treating it as funding. */
function deposit(
	record: ISubmarineSwapRecord
): ISubmarineSwapRecord['funding'] {
	return (
		record.funding ??
		(record.invoiceSource === 'external' ? record.shortDeposit : undefined)
	);
}

/** Verify a recovered refund built by this client, including its witness. */
function signedRefund(
	tx: bitcoin.Transaction,
	script: Buffer,
	record: ISubmarineSwapRecord
): boolean {
	const output = deposit(record);
	if (
		tx.ins.length !== 1 ||
		tx.locktime !== record.refundHeight ||
		tx.outs.length !== 1 ||
		tx.outs[0].script.toString('hex') !== record.refundDestinationScriptHex ||
		!output
	)
		return false;
	try {
		const { signature, hashType } = bitcoin.script.signature.decode(
			tx.ins[0].witness[0]
		);
		if (hashType !== bitcoin.Transaction.SIGHASH_ALL) return false;
		const digest = tx.hashForWitnessV0(
			0,
			script,
			Number(output.valueSat),
			hashType
		);
		return bcrypto.verify(
			digest,
			Buffer.from(record.refundPubkeyHex, 'hex'),
			signature,
			true
		);
	} catch {
		return false;
	}
}

export class SubmarineSwap {
	private rec: ISubmarineSwapRecord;
	private lastStatusPollAt = 0;
	private stopped = false;
	private stopGeneration = 0;
	private running: Promise<ISubmarineSwapRecord> | null = null;
	private ticking: Promise<void> | null = null;
	private funding: Promise<string> | null = null;
	private refunding: Promise<string> | null = null;
	private wake: (() => void) | null = null;

	constructor(
		record: ISubmarineSwapRecord,
		private readonly deps: ISubmarineSwapDeps
	) {
		this.rec = record;
	}

	record(): Readonly<ISubmarineSwapRecord> {
		return structuredClone(this.rec);
	}

	get swapIdHex(): string {
		return this.rec.swapIdHex;
	}

	get state(): ISubmarineSwapRecord['state'] {
		return this.rec.state;
	}

	private persist(patch: Partial<ISubmarineSwapRecord>): void {
		const previous = this.rec;
		const from = previous.state;
		this.rec = this.deps.store.update(this.rec, patch);
		// An underpayment stays CREATED but the UI must stop displaying
		// deposit instructions immediately.
		const depositChanged =
			previous.externalDepositSeen !== this.rec.externalDepositSeen ||
			previous.shortDeposit?.txidHex !== this.rec.shortDeposit?.txidHex ||
			(this.rec.invoiceSource === 'external' &&
				(previous.funding?.confirmedHeight !==
					this.rec.funding?.confirmedHeight ||
					previous.refund?.attempts.at(-1)?.broadcastAt !==
						this.rec.refund?.attempts.at(-1)?.broadcastAt ||
					previous.lastError !== this.rec.lastError));
		if ((this.rec.state !== from || depositChanged) && this.deps.notify) {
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

	private paymentHash(): Buffer {
		return Buffer.from(this.rec.paymentHashHex, 'hex');
	}

	async status(): Promise<ISubmarineSwapStatus> {
		const height = await this.deps.chain.currentHeight();
		const funding = this.rec.funding
			? await this.deps.chain.getOutput(
					this.rec.funding.txidHex,
					this.rec.funding.vout
			  )
			: null;
		const refund = this.rec.refund;
		const latest =
			refund?.attempts.find((a) => a.txidHex === refund.confirmedTxidHex) ??
			refund?.attempts[refund.attempts.length - 1];
		return {
			record: this.record(),
			height,
			blocksToRefund: this.rec.refundHeight - height,
			fundingConfirmations: funding ? funding.confirmations : null,
			refundConfirmations: latest
				? await this.deps.chain.confirmations(
						latest.txidHex,
						latest.broadcastHeight
				  )
				: null,
			invoice: this.rec.invoice?.state
		};
	}

	// ─────────────── funding ───────────────

	/** Check the refund key and current deadlines before showing a deposit address. */
	async checkExternalFunding(): Promise<void> {
		if (this.rec.invoiceSource !== 'external')
			throw new SwapError('a wallet owns this invoice', 'state');
		await submarineRefundKey(this.rec, this.deps.secrets);
		await this.checkFundingWindow();
		const stored = this.deps.store.get(this.swapIdHex);
		if (
			stored?.state !== 'CREATED' ||
			stored.funding ||
			stored.fundingAttempt ||
			stored.externalDepositSeen ||
			stored.shortDeposit
		)
			throw new SwapError('swap is no longer awaiting a deposit', 'state');
	}

	private async checkFundingWindow(): Promise<void> {
		const tip = await this.deps.chain.currentHeight();
		if (!Number.isSafeInteger(tip) || tip < 1)
			throw new SwapError('chain height unknown', 'not_configured');
		if (Date.now() >= this.rec.providerExpiresAt * 1000) {
			throw new SwapError('the provider funding window has closed', 'deadline');
		}
		if (this.rec.invoiceSource === 'external') {
			const latest =
				this.rec.invoiceExpiresAt - (this.rec.minInvoiceExpirySeconds ?? 0);
			if (Date.now() >= latest * 1000)
				throw new SwapError(
					'the receiving invoice is too close to expiry',
					'deadline'
				);
			// Beignet reserves three final-CLTV padding blocks on top of
			// the route budget. The provider's ceiling can be stricter than
			// our own safety window, especially after a long checkout.
			const needed =
				tip +
				this.rec.providerFundingConfirmations +
				this.rec.invoiceFinalCltv +
				this.deps.policy.routeBudgetBlocks +
				3;
			if (
				this.rec.paymentCeilingHeight !== undefined &&
				needed > this.rec.paymentCeilingHeight
			)
				throw new SwapError(
					'too late to fund within the provider payment ceiling',
					'deadline'
				);
		}
		const window = submarineCltvProblem({
			currentHeight: tip,
			refundHeight: this.rec.refundHeight,
			fundingConfirmations: this.rec.providerFundingConfirmations,
			invoiceMinFinalCltv: this.rec.invoiceFinalCltv,
			policy: this.deps.policy
		});
		if (window) throw new SwapError(`too late to fund: ${window}`, 'deadline');
	}

	/**
	 * Send the coins through the funder. The attempt is persisted BEFORE
	 * the wallet is asked, so a crash between the two leaves a record that
	 * says "a funding may exist", never a wallet payment the record knows
	 * nothing about. A second call is refused unless forced: the operator
	 * checks the wallet first.
	 */
	fund(
		opts: { force?: boolean; feeRateSatPerVb?: number } = {}
	): Promise<string> {
		if (this.funding) return this.funding;
		this.funding = this.fundOnce(opts).finally(() => {
			this.funding = null;
		});
		return this.funding;
	}

	private async fundOnce(opts: {
		force?: boolean;
		feeRateSatPerVb?: number;
	}): Promise<string> {
		const generation = this.stopGeneration;
		const previousAttemptAt = this.rec.fundingAttempt?.requestedAt;
		if (
			opts.feeRateSatPerVb !== undefined &&
			(!Number.isFinite(opts.feeRateSatPerVb) || opts.feeRateSatPerVb <= 0)
		) {
			throw new SwapError(
				'funding fee rate must be finite and positive',
				'fee'
			);
		}
		const funder = this.deps.funder;
		if (this.rec.invoiceSource === 'external')
			throw new SwapError('external swaps require manual funding', 'state');
		if (!funder) {
			throw new SwapError(
				'no funder: pass swaps.funder (LndFunder, ClnFunder or your own ISwapFunder), or fund the address yourself and call attachFunding',
				'not_configured'
			);
		}
		if (this.rec.funding) {
			throw new SwapError('this swap is already funded', 'already_funded');
		}
		if (this.rec.state !== 'CREATED') {
			throw new SwapError(`cannot fund a swap in ${this.rec.state}`, 'state');
		}
		if (this.rec.fundingAttempt && !opts.force) {
			throw new SwapError(
				`a funding was already requested at ${new Date(
					this.rec.fundingAttempt.requestedAt
				).toISOString()}${
					this.rec.fundingAttempt.txidHex
						? ` (txid ${this.rec.fundingAttempt.txidHex})`
						: this.rec.fundingAttempt.error
						? ` and failed: ${this.rec.fundingAttempt.error}`
						: ' and its reply was lost'
				}; check the wallet, then fund({ force: true }) or attachFunding()`,
				'already_funded'
			);
		}
		// Verify that our wallet can refund this contract before sending coins.
		await submarineRefundKey(this.rec, this.deps.secrets);
		const invoice = await this.lookupInvoice();
		await this.checkFundingWindow();
		if (invoice.state !== 'open' || invoiceHoldsHtlc(invoice)) {
			throw new SwapError(
				`invoice is ${invoice.state}. Funding requires an open invoice without in-flight HTLCs`,
				'invoice'
			);
		}
		if (generation !== this.stopGeneration) {
			throw new SwapError('swap stopped during funding preparation', 'state');
		}
		const latest = this.deps.store.get(this.swapIdHex) ?? this.rec;
		if (
			latest.state !== 'CREATED' ||
			latest.funding ||
			latest.fundingAttempt?.requestedAt !== previousAttemptAt
		) {
			throw new SwapError(
				'another handle already requested or recorded funding',
				'already_funded'
			);
		}
		const label = `roux-swap-${this.rec.swapIdHex}`;
		this.persist({
			fundingAttempt: {
				requestedAt: Math.max(Date.now(), (previousAttemptAt ?? 0) + 1),
				label
			}
		});
		this.deps.log('swap_funding_requested', {
			swapId: this.rec.swapIdHex,
			address: this.rec.htlcAddress,
			amountSat: this.rec.onchainAmountSat
		});
		let sent: { txidHex: string; vout?: number; rawHex?: string };
		try {
			sent = await funder.fund(
				this.rec.htlcAddress,
				BigInt(this.rec.onchainAmountSat),
				{ label, feeRateSatPerVb: opts.feeRateSatPerVb }
			);
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			this.persist({ fundingAttempt: { ...this.rec.fundingAttempt!, error } });
			this.deps.log('swap_funding_call_failed', {
				swapId: this.rec.swapIdHex,
				error
			});
			throw new SwapError(`funding failed: ${error}`, 'funding_invalid');
		}
		this.persist({
			fundingAttempt: { ...this.rec.fundingAttempt!, txidHex: sent.txidHex }
		});
		if (
			generation === this.stopGeneration &&
			!this.rec.funding &&
			!isTerminalSubmarineSwapState(this.rec.state)
		) {
			await this.adoptFunding(sent.txidHex, sent.vout, 'funder', sent.rawHex);
		}
		return sent.txidHex;
	}

	/**
	 * Send a future refund somewhere else. Only while no refund attempt
	 * exists: an attempt already out pays the old destination, and every
	 * replacement of it is built from the record. A pass in flight, and a
	 * refund already building its bytes, both finish first, so neither can
	 * broadcast to the old destination after this one changed it.
	 */
	async setRefundDestination(script: Buffer): Promise<void> {
		for (const inFlight of [this.ticking, this.refunding]) {
			if (inFlight) await inFlight.catch(() => undefined);
		}
		if (isTerminalSubmarineSwapState(this.rec.state)) {
			throw new SwapError(
				`cannot redirect a swap in ${this.rec.state}`,
				'state'
			);
		}
		if ((this.rec.refund?.attempts.length ?? 0) > 0) {
			throw new SwapError(
				'a refund attempt already pays the current destination',
				'state'
			);
		}
		const destination = assertNativeSegwit(script);
		this.persist({ refundDestinationScriptHex: destination.toString('hex') });
		this.deps.log('swap_refund_destination_set', {
			swapId: this.rec.swapIdHex,
			script: destination.toString('hex')
		});
	}

	/** A funding the host made by hand (or one lost between call and reply). */
	async attachFunding(txidHex: string, vout?: number): Promise<void> {
		if (isTerminalSubmarineSwapState(this.rec.state)) {
			throw new SwapError(`cannot fund a swap in ${this.rec.state}`, 'state');
		}
		if (this.rec.funding) {
			throw new SwapError('this swap is already funded', 'already_funded');
		}
		await this.adoptFunding(txidHex, vout, 'attached');
		if (!this.rec.funding) {
			throw new SwapError(
				`${txidHex} pays nothing the contract accepts`,
				'funding_invalid'
			);
		}
	}

	/** Verify an outpoint against the contract and record it, or do nothing. */
	private async adoptFunding(
		txidHex: string,
		vout: number | undefined,
		source: NonNullable<ISubmarineSwapRecord['funding']>['source'],
		rawHint?: string
	): Promise<void> {
		const outputScript = Buffer.from(this.rec.htlcOutputScriptHex, 'hex');
		let output =
			vout === undefined
				? undefined
				: await this.deps.chain.getOutput(txidHex, vout);
		let raw = await this.deps.chain.getTransaction(txidHex, output?.height);
		if (!raw && rawHint) {
			try {
				const hinted = bitcoin.Transaction.fromHex(rawHint);
				if (hinted.getId() === txidHex) raw = hinted.toBuffer();
			} catch {
				/* not a transaction */
			}
		}
		if (!raw) {
			this.deps.log('swap_funding_not_found', {
				swapId: this.rec.swapIdHex,
				txid: txidHex
			});
			return;
		}
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const index =
			vout ?? tx.outs.findIndex((o) => o.script.equals(outputScript));
		if (index < 0) {
			this.deps.log('swap_funding_rejected', {
				swapId: this.rec.swapIdHex,
				txid: txidHex,
				reason: 'wrong_script'
			});
			return;
		}
		if (output === undefined)
			output = await this.deps.chain.getOutput(txidHex, index);
		const external = this.rec.invoiceSource === 'external';
		const required = BigInt(this.rec.onchainAmountSat);
		const candidate = {
			txidHex,
			tx,
			vout: index,
			outputScript,
			// Also discover positive short deposits for manual recovery.
			// The required amount is checked before adopting any funding.
			onchainAmountSat: external ? 1n : required
		};
		const verdict = verifyFundingOutput({ ...candidate, output });
		// An initial backup knows only the script. The provider's claim or
		// our own refund may have landed before this device saw the deposit.
		const spent =
			!verdict.ok && verdict.reason === 'spent' && external
				? await verifySpentFunding({ ...candidate, chain: this.deps.chain })
				: null;
		if (!verdict.ok && !spent) {
			// A matching on-chain deposit, even one with an unresolved
			// spender, means it would be unsafe to prompt for payment again.
			if (
				external &&
				verdict.reason === 'spent' &&
				!this.rec.externalDepositSeen
			)
				this.persist({ externalDepositSeen: true });
			this.deps.log('swap_funding_rejected', {
				swapId: this.rec.swapIdHex,
				txid: txidHex,
				reason: verdict.reason
			});
			return;
		}
		const valueSat = verdict.ok ? verdict.valueSat : spent!.valueSat;
		const short = valueSat < required;
		if (
			short &&
			this.rec.shortDeposit &&
			BigInt(this.rec.shortDeposit.valueSat) >= valueSat
		)
			return;
		const tip = await this.deps.chain.currentHeight();
		if (
			this.rec.funding ||
			isTerminalSubmarineSwapState(this.rec.state) ||
			(this.rec.shortDeposit && this.rec.refund)
		)
			return;
		const observed = {
			txidHex,
			vout: index,
			valueSat: valueSat.toString(),
			firstSeenHeight: tip,
			confirmedHeight:
				verdict.ok && verdict.height > 0 ? verdict.height : undefined,
			source
		};
		if (short) {
			this.persist({ externalDepositSeen: true, shortDeposit: observed });
			this.deps.log('swap_deposit_short', {
				swapId: this.rec.swapIdHex,
				txid: txidHex
			});
			return;
		}
		this.persist({
			state: this.rec.state === 'CREATED' ? 'FUNDING' : this.rec.state,
			...(external
				? { externalDepositSeen: true, shortDeposit: undefined }
				: {}),
			funding: observed
		});
		this.deps.log('swap_funding_seen', {
			swapId: this.rec.swapIdHex,
			txid: txidHex,
			vout: index,
			confirmations: verdict.ok ? verdict.confirmations : undefined,
			source
		});
	}

	// ─────────────── the invoice ───────────────

	private async lookupInvoice(): Promise<ISwapInvoiceStatus> {
		if (!this.deps.payer?.lookupInvoice) {
			throw new SwapError(
				'the payer cannot look invoices up (lookupInvoice); a submarine swap needs it',
				'not_configured'
			);
		}
		const hash = this.paymentHash();
		const invoice = await this.deps.payer.lookupInvoice(hash);
		if (!invoice.preimage) return invoice;
		if (invoice.state !== 'settled') return { ...invoice, preimage: undefined };
		if (
			invoice.preimage.length !== 32 ||
			!bitcoin.crypto.sha256(invoice.preimage).equals(hash)
		) {
			throw new SwapError(
				'settled invoice preimage does not match this swap',
				'invoice'
			);
		}
		return invoice;
	}

	/** Read the invoice; a settled one ends the swap whatever its state. */
	private async refreshInvoice(): Promise<ISwapInvoiceStatus | null> {
		let status: ISwapInvoiceStatus;
		try {
			status = await this.lookupInvoice();
		} catch (err) {
			this.deps.log('swap_invoice_lookup_failed', {
				swapId: this.rec.swapIdHex,
				error: err instanceof Error ? err.message : String(err)
			});
			return null;
		}
		const previous = this.rec.invoice;
		this.persist({
			invoice: {
				state: status.state,
				preimageHex: status.preimage?.toString('hex'),
				htlcsInFlight: status.htlcsInFlight,
				checkedAt: Date.now(),
				acceptedSeenAt: invoiceHoldsHtlc(status)
					? previous?.acceptedSeenAt ?? Date.now()
					: previous?.acceptedSeenAt
			}
		});
		if (
			status.state === 'settled' &&
			!isTerminalSubmarineSwapState(this.rec.state)
		) {
			const refundOut = (this.rec.refund?.attempts.length ?? 0) > 0;
			this.persist({
				state: 'SETTLED',
				settledBy: 'invoice',
				resolution: this.rec.resolution ?? { kind: 'settled' }
			});
			this.deps.log(
				refundOut ? 'swap_settled_after_refund_broadcast' : 'swap_settled',
				{
					swapId: this.rec.swapIdHex,
					level: refundOut ? 'error' : 'info'
				}
			);
		}
		return status;
	}

	// ─────────────── the pass ───────────────

	/** One reconciliation pass. Deterministic; run() loops it on timers. */
	tick(): Promise<void> {
		if (this.ticking) return this.ticking;
		this.ticking = this.tickOnce().finally(() => {
			this.ticking = null;
		});
		return this.ticking;
	}

	private async tickOnce(): Promise<void> {
		if (isTerminalSubmarineSwapState(this.rec.state)) return;
		const tip = await this.deps.chain.currentHeight();
		const external = this.rec.invoiceSource === 'external';
		const invoice = external ? null : await this.refreshInvoice();
		if (isTerminalSubmarineSwapState(this.rec.state)) return;

		if (!this.rec.funding && !(this.rec.shortDeposit && this.rec.refund))
			await this.discoverFunding();
		if (deposit(this.rec)) await this.checkFunding(tip);
		if (isTerminalSubmarineSwapState(this.rec.state)) return;

		if (this.rec.state === 'CREATED' && !this.rec.funding) {
			// A manually sent deposit can surface even after the offer and
			// refund deadline. It still needs a working recovery path.
			if (external) return;
			// Never funded: the window closes at the refund height, or when
			// the invoice can no longer be paid. An unknown invoice on a
			// minted swap is a lookup problem, not a verdict.
			const closed =
				tip > this.rec.refundHeight ||
				(invoice !== null &&
					(invoice.state === 'expired' || invoice.state === 'cancelled'));
			// A funding request whose reply was lost keeps the swap open: the
			// coins may be on chain, and only the operator can say.
			if (closed && !this.rec.fundingAttempt && !this.funding) {
				this.persist({ state: 'CANCELLED' });
				this.deps.log('swap_cancelled', {
					swapId: this.rec.swapIdHex,
					reason: tip > this.rec.refundHeight ? 'window closed' : invoice?.state
				});
			}
			return;
		}
		if (
			!external &&
			(this.rec.state === 'FUNDING' || this.rec.state === 'FUNDED') &&
			tip >= this.rec.refundHeight
		) {
			try {
				await this.refund();
			} catch (err) {
				if (!(err instanceof SwapError) || err.code !== 'refund_blocked') {
					this.deps.log('swap_refund_failed', {
						swapId: this.rec.swapIdHex,
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}
			return;
		}
		if (this.rec.state === 'REFUND_BROADCAST') {
			await this.followRefund(tip);
		}
	}

	private async pollStatus(): Promise<swaps.ISwapStatus | null> {
		const now = Date.now();
		if (now - this.lastStatusPollAt < this.deps.policy.statusPollMs)
			return null;
		this.lastStatusPollAt = now;
		const requestId = crypto.randomBytes(8);
		try {
			return await exchange(this.deps.link, {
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
		} catch (err) {
			this.deps.log('swap_status_poll_failed', {
				swapId: this.rec.swapIdHex,
				error: String(err)
			});
			return null;
		}
	}

	/**
	 * Find the funding: the attempt's txid, the wallet's own record of it,
	 * a scan of the contract script, the provider's hint. Each candidate is
	 * verified against the chain before it is adopted.
	 */
	private async discoverFunding(): Promise<void> {
		const attempt = this.rec.fundingAttempt;
		if (attempt?.txidHex) {
			await this.adoptFunding(attempt.txidHex, undefined, 'funder');
			if (this.rec.funding) return;
		}
		if (attempt && this.deps.funder?.findFunding) {
			try {
				const found = await this.deps.funder.findFunding(
					this.rec.htlcAddress,
					attempt.label
				);
				if (found) {
					await this.adoptFunding(found.txidHex, found.vout, 'funder');
					if (this.rec.funding) {
						if (found.txidHex !== this.rec.fundingAttempt?.txidHex)
							this.persist({
								fundingAttempt: { ...attempt, txidHex: found.txidHex }
							});
						return;
					}
				}
			} catch (err) {
				this.deps.log('swap_funding_lookup_failed', {
					swapId: this.rec.swapIdHex,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}
		const outputScript = Buffer.from(this.rec.htlcOutputScriptHex, 'hex');
		if (this.deps.chain.findOutputs) {
			for (const c of await this.deps.chain.findOutputs(outputScript)) {
				await this.adoptFunding(c.txidHex, c.vout, 'discovered');
				if (this.rec.funding) return;
			}
		}
		if (
			this.rec.invoiceSource === 'external' &&
			this.deps.chain.findFundingHistory
		) {
			for (const c of await this.deps.chain.findFundingHistory(outputScript)) {
				await this.adoptFunding(c.txidHex, c.vout, 'discovered');
				if (this.rec.funding) return;
			}
		}
		// A known manual deposit needs chain monitoring only. In particular
		// do not solicit a provider hint about a short deposit.
		if (this.rec.externalDepositSeen) return;
		const status = await this.pollStatus();
		if (
			status?.found &&
			status.fundingTxid &&
			status.fundingVout !== undefined
		) {
			await this.adoptFunding(
				status.fundingTxid.toString('hex'),
				status.fundingVout,
				'discovered'
			);
		}
	}

	private async checkFunding(tip: number): Promise<void> {
		const funding = deposit(this.rec)!;
		const output = await this.deps.chain.getOutput(
			funding.txidHex,
			funding.vout
		);
		if (!output) {
			await this.classifyMissingFunding(tip);
			return;
		}
		if (!this.rec.funding) return;
		const confirmedHeight = output.height > 0 ? output.height : undefined;
		if (funding.confirmedHeight !== confirmedHeight) {
			this.persist({ funding: { ...funding, confirmedHeight } });
		}
		const depth = this.rec.providerFundingConfirmations;
		if (this.rec.state === 'FUNDING' && output.confirmations >= depth) {
			this.persist({ state: 'FUNDED' });
			this.deps.log('swap_funded', {
				swapId: this.rec.swapIdHex,
				height: output.height,
				tip
			});
		} else if (
			this.rec.state === 'FUNDED' &&
			!this.rec.refund &&
			output.confirmations < depth
		) {
			this.persist({ state: 'FUNDING' });
			this.deps.log('swap_funding_demoted', {
				swapId: this.rec.swapIdHex,
				confirmations: output.confirmations,
				depth
			});
		}
	}

	/**
	 * The output is gone. Our own refund confirmed is REFUNDED; the claim
	 * branch is SETTLED (the preimage is on chain, so the invoice is paid or
	 * about to be); anything else is a resolution we cannot name; no
	 * spender at all with the funding unknown to the source is a reorg.
	 */
	private async classifyMissingFunding(tip: number): Promise<void> {
		const funding = deposit(this.rec)!;
		const outputScript = Buffer.from(this.rec.htlcOutputScriptHex, 'hex');
		const ours = new Map(
			(this.rec.refund?.attempts ?? []).map((a) => [a.txidHex, a] as const)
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
			for (const a of ours.values()) {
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
		if (!spender && !this.rec.shortDeposit) {
			const status = await this.pollStatus();
			if (status?.found && status.resolutionTxid) {
				spender = status.resolutionTxid.toString('hex');
				heightHint = status.resolutionHeight;
			}
		}
		if (!spender) {
			const fundingKnown = await this.deps.chain.getTransaction(
				funding.txidHex,
				funding.confirmedHeight
			);
			if (fundingKnown) {
				this.deps.log('swap_refund_status_unknown', {
					swapId: this.rec.swapIdHex,
					attempts: [...ours.keys()]
				});
				return;
			}
		}
		if (spender && ours.has(spender)) {
			const confs =
				(await this.deps.chain.confirmations(
					spender,
					ours.get(spender)!.broadcastHeight
				)) ?? 0;
			if (confs >= this.deps.policy.refundConfirmations) {
				this.persist({
					state: 'REFUNDED',
					refund: {
						...this.rec.refund!,
						confirmedTxidHex: spender,
						confirmedHeight: tip - confs + 1
					},
					resolution: { kind: 'refund', txidHex: spender }
				});
				this.deps.log('swap_refunded', {
					swapId: this.rec.swapIdHex,
					txid: spender
				});
			}
			return;
		}
		if (spender) {
			const raw = await this.deps.chain.getTransaction(spender, heightHint);
			if (!raw) return;
			const tx = bitcoin.Transaction.fromBuffer(raw);
			const script = swaps.buildSwapHtlc(this.htlc()).witnessScript;
			const input = tx.ins.find(
				(i) =>
					Buffer.from(i.hash).reverse().toString('hex') === funding.txidHex &&
					i.index === funding.vout
			);
			if (!input || tx.getId() !== spender) return;
			if (this.rec.funding && isClaimWitness(input.witness, script)) {
				const fundingRaw = await this.deps.chain.getTransaction(
					funding.txidHex,
					funding.confirmedHeight
				);
				// With no invoice lookup we must verify the full claim signature.
				if (!fundingRaw && this.rec.invoiceSource === 'external') return;
				const preimage = fundingRaw
					? swaps.extractSwapPreimage(tx, {
							htlc: this.htlc(),
							fundingTransaction: bitcoin.Transaction.fromBuffer(fundingRaw),
							outputIndex: funding.vout
					  })
					: input.witness[1];
				if (
					!preimage ||
					!bitcoin.crypto.sha256(preimage).equals(this.paymentHash())
				)
					return;
				const expectedClaim =
					this.rec.invoice?.state === 'settled' ||
					this.rec.invoiceSource === 'external';
				this.persist({
					state: 'SETTLED',
					settledBy: this.rec.settledBy ?? 'chain',
					resolution: { kind: 'claim', txidHex: spender },
					invoice: {
						...(this.rec.invoice ?? {
							state: 'unknown',
							checkedAt: Date.now()
						}),
						preimageHex: preimage.toString('hex')
					}
				});
				this.deps.log(
					expectedClaim
						? 'swap_claimed_by_provider'
						: 'swap_preimage_on_chain_invoice_unpaid',
					{
						swapId: this.rec.swapIdHex,
						txid: spender,
						level: expectedClaim ? 'info' : 'error'
					}
				);
				return;
			}
			const confirmations =
				(await this.deps.chain.confirmations(spender, heightHint)) ?? 0;
			if (confirmations < 1) return;
			if (
				this.rec.invoiceSource === 'external' &&
				isRefundWitness(input.witness, script)
			) {
				// A backup made before funding has no local refund txid. Record
				// only the observed resolution, never invent signed attempts.
				if (
					confirmations < this.deps.policy.refundConfirmations ||
					!signedRefund(tx, script, this.rec)
				)
					return;
				this.persist({
					state: 'REFUNDED',
					resolution: { kind: 'refund', txidHex: spender }
				});
				return;
			}
			this.persist({
				state: 'CANCELLED',
				resolution: { kind: 'other', txidHex: spender }
			});
			this.deps.log('swap_resolved_by_other', {
				swapId: this.rec.swapIdHex,
				txid: spender,
				level: 'error'
			});
			return;
		}
		// No spender anywhere: reorged away. Keep the attempt, look again.
		this.deps.log('swap_funding_reorged', {
			swapId: this.rec.swapIdHex,
			txid: funding.txidHex
		});
		this.persist({
			funding: undefined,
			...(this.rec.invoiceSource === 'external'
				? { externalDepositSeen: true, shortDeposit: undefined }
				: {}),
			state:
				this.rec.state === 'FUNDING' || this.rec.state === 'FUNDED'
					? 'CREATED'
					: this.rec.state
		});
	}

	// ─────────────── the refund ───────────────

	/**
	 * Build, persist, then broadcast a refund. Preparation (bytes, fee,
	 * signature) first; the judgement last: the height, the unspent output,
	 * and the invoice as the node reports it NOW.
	 *
	 * One refund at a time: a second call while one is in flight joins it
	 * rather than building a competing spend, and its options are the first
	 * caller's. `setRefundDestination` waits for it, so a refund cannot
	 * broadcast to the destination this one just replaced.
	 *
	 * External invoice: only pass allowUnknownInvoice after verifying in
	 * the receiving wallet that the invoice is unpaid and has no payment
	 * pending. Never call this automatically for external invoices.
	 */
	refund(
		opts: { feeRateSatPerVb?: number; allowUnknownInvoice?: boolean } = {}
	): Promise<string> {
		if (this.refunding) return this.refunding;
		this.refunding = this.refundOnce(opts).finally(() => {
			this.refunding = null;
		});
		return this.refunding;
	}

	private async refundOnce(opts: {
		feeRateSatPerVb?: number;
		allowUnknownInvoice?: boolean;
	}): Promise<string> {
		const short =
			this.rec.invoiceSource === 'external' &&
			!this.rec.funding &&
			!!this.rec.shortDeposit;
		if (
			!(short && this.rec.state === 'CREATED') &&
			this.rec.state !== 'FUNDING' &&
			this.rec.state !== 'FUNDED' &&
			this.rec.state !== 'REFUND_BROADCAST'
		) {
			throw new SwapError(`cannot refund a swap in ${this.rec.state}`, 'state');
		}
		const funding = deposit(this.rec);
		if (!funding) {
			throw new SwapError('no funding is recorded for this swap', 'state');
		}
		const raw = await this.deps.chain.getTransaction(
			funding.txidHex,
			funding.confirmedHeight
		);
		if (!raw) {
			throw new SwapError(
				'funding transaction is not available',
				'funding_invalid'
			);
		}
		const rate =
			opts.feeRateSatPerVb ??
			(await this.deps.chain.estimateFeeRateSatPerVb?.(2)) ??
			this.deps.policy.defaultFeeRateSatPerVb;
		const privateKey = await submarineRefundKey(this.rec, this.deps.secrets);
		const built = feeForRate(
			(feeSat) =>
				swaps.buildSwapRefundTx({
					htlc: this.htlc(),
					fundingTransaction: bitcoin.Transaction.fromBuffer(raw),
					outputIndex: funding.vout,
					destinationScript: Buffer.from(
						this.rec.refundDestinationScriptHex,
						'hex'
					),
					feeSatoshis: feeSat,
					privateKey
				}),
			rate,
			{ maxFeeSat: this.deps.policy.maxRefundFeeSat }
		);
		// The judgement, last.
		const tip = await this.deps.chain.currentHeight();
		if (!Number.isSafeInteger(tip) || tip < this.rec.refundHeight) {
			throw new SwapError(
				`refund height ${this.rec.refundHeight} not reached (tip ${tip})`,
				'deadline'
			);
		}
		const output = await this.deps.chain.getOutput(
			funding.txidHex,
			funding.vout
		);
		const latest = deposit(this.rec);
		if (
			!output ||
			latest?.txidHex !== funding.txidHex ||
			latest.vout !== funding.vout ||
			output.valueSat !== BigInt(funding.valueSat) ||
			!verifyFundingOutput({
				txidHex: funding.txidHex,
				tx: bitcoin.Transaction.fromBuffer(raw),
				vout: funding.vout,
				outputScript: Buffer.from(this.rec.htlcOutputScriptHex, 'hex'),
				onchainAmountSat: BigInt(
					short ? funding.valueSat : this.rec.onchainAmountSat
				),
				output
			}).ok
		) {
			throw new SwapError(
				'funding output is spent or gone; the next pass classifies it',
				'funding_invalid'
			);
		}
		const blocked = (reason: string): SwapError => {
			this.persist({ refundBlockedReason: reason });
			this.deps.log('swap_refund_blocked', {
				swapId: this.rec.swapIdHex,
				reason
			});
			return new SwapError(`refund withheld: ${reason}`, 'refund_blocked');
		};
		if (this.rec.invoiceSource === 'external') {
			if (opts.allowUnknownInvoice !== true)
				throw blocked(
					'confirm that the external invoice is unpaid and has no payment pending'
				);
			if (
				this.rec.invoice?.preimageHex ||
				this.rec.invoice?.state === 'settled' ||
				(this.rec.invoice && invoiceHoldsHtlc(this.rec.invoice))
			)
				throw blocked('invoice has an observed payment or a pending HTLC');
		} else {
			await this.checkInvoiceForRefund(opts.allowUnknownInvoice, blocked);
		}
		if (isTerminalSubmarineSwapState(this.rec.state)) {
			throw new SwapError(`swap became ${this.rec.state}`, 'state');
		}
		const attempt: ISubmarineSwapRefundAttempt = {
			txidHex: built.tx.getId(),
			rawHex: built.tx.toHex(),
			feeSat: built.feeSat.toString(),
			feeRateSatPerVb: built.feeRateSatPerVb,
			builtAt: Date.now()
		};
		// Persisted BEFORE broadcast: a crash after the send still knows the bytes.
		this.persist({
			state: 'REFUND_BROADCAST',
			refund: { attempts: [...(this.rec.refund?.attempts ?? []), attempt] },
			refundBlockedReason: undefined
		});
		await this.broadcastLatest(tip);
		return attempt.txidHex;
	}

	private async checkInvoiceForRefund(
		allowUnknownInvoice: boolean | undefined,
		blocked: (reason: string) => SwapError
	): Promise<void> {
		let invoice: ISwapInvoiceStatus;
		try {
			invoice = await this.lookupInvoice();
		} catch (err) {
			throw blocked(
				`invoice lookup failed (${
					err instanceof Error ? err.message : String(err)
				})`
			);
		}
		if (invoice.state === 'settled') {
			this.persist({
				state: 'SETTLED',
				settledBy: 'invoice',
				resolution: this.rec.resolution ?? { kind: 'settled' },
				invoice: {
					state: 'settled',
					preimageHex: invoice.preimage?.toString('hex'),
					checkedAt: Date.now()
				}
			});
			throw blocked('the invoice is settled: nothing to refund');
		}
		if (invoiceHoldsHtlc(invoice)) {
			throw blocked(
				'an HTLC is in flight for the invoice: the provider may still settle it'
			);
		}
		if (invoice.state === 'unknown' && !allowUnknownInvoice) {
			throw blocked(
				'the node does not know the invoice; pass allowUnknownInvoice to refund anyway'
			);
		}
	}

	private markBroadcast(tip: number): void {
		const attempts = this.rec.refund!.attempts;
		const updated = attempts.map((a, i) =>
			i === attempts.length - 1 && a.broadcastAt === undefined
				? { ...a, broadcastAt: Date.now(), broadcastHeight: tip }
				: a
		);
		this.persist({
			refund: { ...this.rec.refund!, attempts: updated },
			lastError: undefined
		});
	}

	private async broadcastLatest(tip: number): Promise<void> {
		const attempts = this.rec.refund!.attempts;
		const latest = attempts[attempts.length - 1];
		try {
			await this.deps.chain.broadcast(latest.rawHex);
			this.markBroadcast(tip);
			this.deps.log('swap_refund_broadcast', {
				swapId: this.rec.swapIdHex,
				txid: latest.txidHex,
				feeSat: latest.feeSat
			});
		} catch (err) {
			this.persist({
				lastError: err instanceof Error ? err.message : String(err)
			});
			this.deps.log('swap_refund_broadcast_failed', {
				swapId: this.rec.swapIdHex,
				error: String(err)
			});
		}
	}

	private async followRefund(tip: number): Promise<void> {
		const attempts = this.rec.refund?.attempts ?? [];
		let latestSeen = false;
		for (const a of attempts) {
			const confs = await this.deps.chain.confirmations(
				a.txidHex,
				a.broadcastHeight
			);
			latestSeen = confs !== null;
			if (confs !== null && confs >= this.deps.policy.refundConfirmations) {
				this.persist({
					state: 'REFUNDED',
					refund: {
						...this.rec.refund!,
						confirmedTxidHex: a.txidHex,
						confirmedHeight: tip - confs + 1
					},
					resolution: { kind: 'refund', txidHex: a.txidHex }
				});
				this.deps.log('swap_refunded', {
					swapId: this.rec.swapIdHex,
					txid: a.txidHex
				});
				return;
			}
		}
		// The output may have gone to the provider's claim meanwhile; our own
		// unconfirmed refund spending it is not a resolution yet.
		const funding = deposit(this.rec);
		if (!funding) return;
		const output = await this.deps.chain.getOutput(
			funding.txidHex,
			funding.vout
		);
		if (!output) {
			const before = this.rec.state;
			await this.classifyMissingFunding(tip);
			if (this.rec.state !== before || !deposit(this.rec)) return;
		}
		let latest = attempts.at(-1);
		if (!latest) return;
		if (
			latestSeen &&
			(latest.broadcastAt === undefined || this.rec.lastError)
		) {
			// Recover a lost broadcast acknowledgement from chain evidence.
			this.markBroadcast(tip);
			latest = this.rec.refund!.attempts.at(-1)!;
		}
		if (latest.broadcastAt === undefined) {
			await this.broadcastLatest(tip);
			return;
		}
		const due =
			latest.broadcastHeight !== undefined &&
			tip - latest.broadcastHeight >= this.deps.policy.bumpAfterBlocks;
		if (due) {
			await this.bumpRefund(tip);
			return;
		}
		// Retry dropped transactions, while leaving accepted ones alone.
		if (!latestSeen) await this.broadcastLatest(tip);
	}

	/** Replace the unconfirmed refund with one paying more (BIP 125). */
	async bumpRefund(tip?: number): Promise<string | null> {
		const attempts = this.rec.refund?.attempts ?? [];
		const latest = attempts[attempts.length - 1];
		if (!latest || this.rec.state !== 'REFUND_BROADCAST') return null;
		const height = tip ?? (await this.deps.chain.currentHeight());
		const funding = deposit(this.rec);
		if (!funding) return null;
		const raw = await this.deps.chain.getTransaction(
			funding.txidHex,
			funding.confirmedHeight
		);
		if (!raw) return null;
		const rate = bumpedFeeRate(latest.feeRateSatPerVb, this.deps.policy);
		const privateKey = await submarineRefundKey(this.rec, this.deps.secrets);
		let built;
		try {
			built = feeForRate(
				(feeSat) =>
					swaps.buildSwapRefundTx({
						htlc: this.htlc(),
						fundingTransaction: bitcoin.Transaction.fromBuffer(raw),
						outputIndex: funding.vout,
						destinationScript: Buffer.from(
							this.rec.refundDestinationScriptHex,
							'hex'
						),
						feeSatoshis: feeSat,
						privateKey
					}),
				rate,
				{ maxFeeSat: this.deps.policy.maxRefundFeeSat }
			);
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
			await this.broadcastLatest(height);
			return null;
		}
		const attempt: ISubmarineSwapRefundAttempt = {
			txidHex: built.tx.getId(),
			rawHex: built.tx.toHex(),
			feeSat: built.feeSat.toString(),
			feeRateSatPerVb: built.feeRateSatPerVb,
			builtAt: Date.now()
		};
		this.persist({
			refund: { ...this.rec.refund!, attempts: [...attempts, attempt] }
		});
		await this.broadcastLatest(height);
		return attempt.txidHex;
	}

	// ─────────────── lifecycle ───────────────

	/** After a restart: an unfunded swap whose window closed. */
	markCancelled(): void {
		if (
			this.rec.invoiceSource !== 'external' &&
			!isTerminalSubmarineSwapState(this.rec.state) &&
			!this.rec.funding &&
			!this.rec.fundingAttempt
		) {
			this.persist({ state: 'CANCELLED' });
		}
	}

	/**
	 * Fund if a funder is configured and nothing was ever requested, then
	 * loop tick() until the swap is terminal or stop().
	 */
	run(opts: { fund?: boolean } = {}): Promise<ISubmarineSwapRecord> {
		if (this.running) return this.running;
		this.stopped = false;
		this.running = (async (): Promise<ISubmarineSwapRecord> => {
			if (!isTerminalSubmarineSwapState(this.rec.state)) {
				await submarineRefundKey(this.rec, this.deps.secrets);
				if (this.stopped) return this.record();
			}
			if (
				this.rec.state === 'CREATED' &&
				!this.rec.funding &&
				!this.rec.fundingAttempt &&
				this.deps.funder &&
				opts.fund !== false
			) {
				void this.fund().catch((err) => {
					this.deps.log('swap_fund_failed', {
						swapId: this.rec.swapIdHex,
						error: err instanceof Error ? err.message : String(err)
					});
				});
			}
			while (!this.stopped && !isTerminalSubmarineSwapState(this.rec.state)) {
				try {
					await this.tick();
				} catch (err) {
					this.deps.log('swap_tick_failed', {
						swapId: this.rec.swapIdHex,
						error: String(err)
					});
				}
				if (this.stopped || isTerminalSubmarineSwapState(this.rec.state)) break;
				await new Promise<void>((resolve) => {
					const t = setTimeout(resolve, this.deps.policy.chainPollMs);
					this.wake = (): void => {
						clearTimeout(t);
						resolve();
					};
				});
			}
			return this.record();
		})().finally(() => {
			this.running = null;
			this.wake = null;
		});
		return this.running;
	}

	/** Cut a run() wait short (a test that just mined a block). */
	poke(): void {
		this.wake?.();
	}

	/**
	 * Park the swap: no further ticks, and the promise resolves once the
	 * pass in flight (if any) has finished writing. Nothing is cancelled: a
	 * funding already sent stays sent, a refund already broadcast keeps
	 * confirming, and `resume()` continues from the record.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.stopGeneration++;
		this.wake?.();
		if (this.ticking) await this.ticking.catch(() => undefined);
		if (this.refunding) await this.refunding.catch(() => undefined);
		// A funding call in flight is not awaited: the attempt is persisted,
		// and a wallet that never answers must not hold shutdown hostage;
		// resume() finds the funding or reports it unknown.
		if (this.running) await this.running.catch(() => undefined);
	}
}
