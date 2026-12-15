/**
 * Submarine swaps against a beignet provider (on-chain to Lightning).
 *
 *   quote (client.ts)   SWAP_QUOTE_REQUEST (48) with direction 2
 *   create()            the invoice minted on OUR node (or supplied by the
 *                       host), SWAP_SUBMARINE_CREATE (54) ->
 *                       SWAP_SUBMARINE_CREATE_ACK (55); the ack is verified
 *                       (the contract rebuilt from OUR refund key and the
 *                       provider's claim key, the invoice and amounts, the
 *                       refund window, the CLTV fit) and only then a CREATED
 *                       record is persisted. Nothing is funded here.
 *   run()               create, fund through the funder, follow to the end.
 *   resume()            after a restart: every record re-checked.
 */

import crypto from 'crypto';
import { crypto as bcrypto, message, swaps } from 'beignet/lightning';
import {
	RouxLog,
	RouxNetwork,
	Sats,
	assertPubkeyHex,
	toBeignetNetwork
} from '../types';
import { exchange } from '../link/exchange';
import { deliverIsolated } from '../link/types';
import { EphemeralStorageError, MemoryStorage } from '../storage';
import { SubmarineSwapStore } from './store';
import {
	deriveSwapSecret,
	newSwapSecretRef,
	submarineRefundKey
} from './secrets';
import {
	requestSwapQuote,
	swapFeeCeiling,
	swapSats,
	swapTimeoutError
} from './request';
import { SubmarineSwap } from './submarine';
import {
	assertNativeSegwit,
	decodeSuppliedInvoice,
	submarineCltvProblem,
	verifySubmarineAck
} from './verify';
import type { ISwapClientOptions } from './client';
import {
	ISubmarineSwapChange,
	ISubmarineSwapRecord,
	ISwapChain,
	ISwapClientPolicy,
	ISwapInvoiceSource,
	SwapError,
	isTerminalSubmarineSwapState
} from './types';

export interface ISubmarineSwapCreateParams {
	/** On-chain amount to lock (sat); the invoice is this minus the fee. */
	amountSat: Sats;
	/**
	 * A BOLT 11 invoice for the quoted invoice amount. The
	 * fee may include up to submarineFeeSlackSat in whole satoshis.
	 * By default the host's node must own it, or mints one if omitted.
	 */
	invoice?: string;
	/**
	 * Use a fresh, unpaid invoice from a separate receiving wallet, with
	 * explicit refundDestinationScript and manual on-chain funding. Never
	 * reuse an invoice or share its preimage. There is no node lookup:
	 * the provider's claim is observable, receipt by the payee is not.
	 * A refund requires manual confirmation that no payment is in flight.
	 */
	externalInvoice?: boolean;
	/** The most to give up below the amount (sat); default 3% plus 1000. */
	maxTotalFeeSat?: Sats;
	/** 32-byte refund private key; random unless given. Refused with `swaps.secrets`. */
	refundKey?: Buffer;
	/** Native-segwit output script a refund pays; default the payer's wallet. */
	refundDestinationScript?: Buffer;
	timeoutMs?: number;
}

export interface ISubmarineResumeReport {
	resumed: SubmarineSwap[];
	/** CREATED records nothing was ever sent for. */
	needsFunding: SubmarineSwap[];
	/** CREATED records whose funding call was made and its reply lost. */
	fundingUnknown: SubmarineSwap[];
	terminal: number;
	errors: Array<{ swapIdHex: string; error: string }>;
}

export class SubmarineSwapClient {
	private readonly store: SubmarineSwapStore;
	private readonly live = new Map<string, SubmarineSwap>();
	private readonly listeners = new Set<
		(change: ISubmarineSwapChange) => void
	>();

	constructor(
		private readonly options: ISwapClientOptions,
		private readonly policy: ISwapClientPolicy,
		private readonly log: RouxLog
	) {
		this.store = new SubmarineSwapStore(options.storage ?? new MemoryStorage());
	}

	private deps(external: boolean): {
		payer?: ISwapInvoiceSource;
		chain: ISwapChain;
	} {
		const source = this.options.invoiceSource ?? this.options.payer;
		const missing = [
			!external && !source?.lookupInvoice
				? 'an invoiceSource or payer with lookupInvoice (LndPayer, ClnPayer or your own ISwapInvoiceSource)'
				: null,
			!this.options.chain
				? 'chain (BitcoinCoreChain, ElectrumChain or your own ISwapChain)'
				: null
		].filter((m): m is string => m !== null);
		if (missing.length > 0) {
			throw new SwapError(
				`submarine swaps need ${missing.join(' and ')}`,
				'not_configured'
			);
		}
		return {
			payer: external ? undefined : (source as ISwapInvoiceSource),
			chain: this.options.chain!
		};
	}

	private wrap(record: ISubmarineSwapRecord): SubmarineSwap {
		if (record.network !== this.options.network) {
			throw new SwapError(
				`swap ${record.swapIdHex} belongs to ${record.network}, client uses ${this.options.network}`,
				'storage'
			);
		}
		const existing = this.live.get(record.swapIdHex);
		if (existing) return existing;
		const external = record.invoiceSource === 'external';
		const { payer, chain } = this.deps(external);
		const swap = new SubmarineSwap(record, {
			link: this.options.link,
			payer,
			funder: external ? undefined : this.options.funder,
			chain,
			store: this.store,
			policy: this.policy,
			secrets: this.options.secrets,
			log: this.log,
			notify: (change): void =>
				deliverIsolated(this.listeners, change, (err) =>
					this.log('swap_listener_failed', {
						swapId: change.swapIdHex,
						error: String(err)
					})
				)
		});
		this.live.set(record.swapIdHex, swap);
		return swap;
	}

	list(): SubmarineSwap[] {
		return this.store.list().map((r) => this.wrap(r));
	}

	get(swapIdHex: string): SubmarineSwap | null {
		const r = this.store.get(swapIdHex);
		return r ? this.wrap(r) : null;
	}

	/**
	 * Open a swap: quoted, invoiced on our node, verified terms, persisted
	 * CREATED, nothing funded. The refund destination is resolved now so a
	 * refund after a crash needs no wallet.
	 */
	async create(
		providerPubkeyHex: string,
		params: ISubmarineSwapCreateParams
	): Promise<SubmarineSwap> {
		const peer = assertPubkeyHex(providerPubkeyHex, 'provider pubkey');
		if (
			params.externalInvoice !== undefined &&
			typeof params.externalInvoice !== 'boolean'
		) {
			throw new SwapError('externalInvoice must be a boolean', 'policy');
		}
		const external = params.externalInvoice === true;
		const { payer, chain } = this.deps(external);
		if (external && !params.invoice) {
			throw new SwapError(
				'external payment requires a supplied invoice',
				'invoice'
			);
		}
		if (external && !params.refundDestinationScript) {
			throw new SwapError(
				'external payment requires a refund destination',
				'destination'
			);
		}
		const secrets = this.options.secrets;
		if (this.options.refuseEphemeralStorage ?? !this.options.storage) {
			throw new EphemeralStorageError(
				'a submarine swap (its refund recovery record)'
			);
		}
		const amountSat = swapSats(params.amountSat, 'amountSat');
		if (amountSat <= 0n)
			throw new SwapError('amountSat must be positive', 'policy');
		const maxTotalFeeSat = swapFeeCeiling(amountSat, params.maxTotalFeeSat);
		if (secrets && params.refundKey !== undefined) {
			throw new SwapError(
				'Pass either refundKey or swaps.secrets for a submarine swap',
				'policy'
			);
		}
		const secretRef = secrets && newSwapSecretRef(secrets);
		const refundKey =
			secrets && secretRef
				? await deriveSwapSecret(secrets, secretRef.idHex, 'refund')
				: params.refundKey
				? Buffer.from(params.refundKey)
				: crypto.randomBytes(32);
		if (!bcrypto.isValidPrivateKey(refundKey))
			throw new SwapError('refundKey is not a valid scalar', 'policy');
		const refundPubkey = bcrypto.getPublicKey(refundKey);
		const currentHeight = await chain.currentHeight();
		if (!Number.isSafeInteger(currentHeight) || currentHeight < 1)
			throw new SwapError('chain height unknown', 'not_configured');
		const timeoutMs = params.timeoutMs ?? this.policy.replyTimeoutMs;

		// The quote names the fee floor and the window the provider would
		// use; the invoice is minted for the amount minus that fee plus a
		// little slack so a fee estimate that moved between the two calls
		// cannot refuse the create.
		const q = await requestSwapQuote(
			this.options.link,
			peer,
			swaps.SwapWireDirection.SUBMARINE,
			amountSat,
			timeoutMs
		);
		if (!q.accepted) {
			throw new SwapError(
				`provider declined the quote: ${
					swaps.SwapRefusalReason[q.reason] ?? q.reason
				}${q.reasonText ? ` (${q.reasonText})` : ''}`,
				'provider_declined'
			);
		}
		if (q.refundDeltaBlocks < this.policy.minRefundDeltaBlocks) {
			throw new SwapError(
				'quoted refund window is below the policy minimum',
				'refund_too_soon'
			);
		}
		if (q.refundDeltaBlocks > this.policy.maxRefundDeltaBlocks) {
			throw new SwapError(
				'quoted refund window exceeds the policy maximum',
				'refund_too_late'
			);
		}
		if (
			q.fundingConfirmations < 1 ||
			q.fundingConfirmations > this.policy.maxProviderFundingConfirmations
		) {
			throw new SwapError(
				'quoted funding confirmations are outside policy',
				'policy'
			);
		}
		const maximumOfferedFee = q.totalFeeSat + this.policy.submarineFeeSlackSat;
		const supplied =
			params.invoice !== undefined
				? decodeSuppliedInvoice(params.invoice)
				: undefined;
		let totalFeeSat = maximumOfferedFee;
		if (supplied) {
			const invoiceMsat = supplied.amountMsat;
			if (
				invoiceMsat === undefined ||
				invoiceMsat <= 0n ||
				invoiceMsat % 1000n !== 0n
			) {
				throw new SwapError(
					'invoice must specify a positive whole-satoshi amount',
					'invoice'
				);
			}
			totalFeeSat = amountSat - invoiceMsat / 1000n;
			if (totalFeeSat < q.totalFeeSat || totalFeeSat > maximumOfferedFee) {
				throw new SwapError(
					`invoice must leave a fee between ${q.totalFeeSat} and ${maximumOfferedFee} sat`,
					'invoice'
				);
			}
		}
		if (totalFeeSat > maxTotalFeeSat) {
			throw new SwapError(
				`fee ${totalFeeSat} sat (provider quoted ${q.totalFeeSat}) exceeds the ${maxTotalFeeSat} sat ceiling`,
				'fee'
			);
		}
		if (totalFeeSat >= amountSat) {
			throw new SwapError('fee leaves nothing to receive', 'fee');
		}
		const invoiceAmountMsat = (amountSat - totalFeeSat) * 1000n;

		let destination: Buffer;
		if (params.refundDestinationScript) {
			destination = assertNativeSegwit(params.refundDestinationScript);
		} else if (this.options.destination) {
			destination = assertNativeSegwit(await this.options.destination());
		} else if (payer?.newDestinationScript) {
			destination = assertNativeSegwit(await payer.newDestinationScript());
		} else {
			throw new SwapError(
				'no refund destination: pass refundDestinationScript or an invoice source that hands out addresses',
				'destination'
			);
		}

		// The invoice: supplied and checked, or minted. Its final CLTV must
		// fit the window the quote describes, judged before anything is
		// minted or sent.
		let bolt11: string;
		let paymentHash: Buffer;
		let invoiceFinalCltv: number;
		let invoiceSource: ISubmarineSwapRecord['invoiceSource'];
		if (supplied) {
			const decoded = supplied;
			if (decoded.network !== toBeignetNetwork(this.options.network)) {
				throw new SwapError('invoice is for another network', 'invoice');
			}
			if (
				decoded.expiresAt * 1000 - Date.now() <
				q.invoiceExpirySeconds * 1000
			) {
				throw new SwapError(
					`invoice expires within the ${q.invoiceExpirySeconds} seconds the provider requires`,
					'invoice'
				);
			}
			if (this.store.has(decoded.paymentHash.toString('hex'))) {
				throw new SwapError(
					'a swap with this payment hash already exists',
					'state'
				);
			}
			if (!external) {
				const known = await payer!.lookupInvoice(decoded.paymentHash);
				if (known.state !== 'open') {
					throw new SwapError(
						`the node reports the invoice as ${known.state}; only an open invoice of this node can be swapped`,
						'invoice'
					);
				}
			}
			bolt11 = params.invoice!;
			paymentHash = decoded.paymentHash;
			invoiceFinalCltv = decoded.minFinalCltvExpiry;
			invoiceSource = external ? 'external' : 'supplied';
		} else {
			if (!payer?.createInvoice) {
				throw new SwapError(
					'the invoice source must implement createInvoice or receive a supplied invoice',
					'not_configured'
				);
			}
			invoiceFinalCltv = this.policy.invoiceFinalCltvBlocks;
			const fit = submarineCltvProblem({
				currentHeight,
				refundHeight: currentHeight + q.refundDeltaBlocks,
				fundingConfirmations: q.fundingConfirmations,
				invoiceMinFinalCltv: invoiceFinalCltv,
				policy: this.policy
			});
			if (fit) throw new SwapError(fit, 'cltv_unsafe');
			const minted = await payer.createInvoice({
				amountMsat: invoiceAmountMsat,
				description: `submarine swap with ${peer.slice(0, 16)}`,
				expirySeconds: Math.max(
					this.policy.invoiceExpirySeconds,
					q.invoiceExpirySeconds * 2
				),
				minFinalCltvExpiry: invoiceFinalCltv
			});
			bolt11 = minted.bolt11;
			paymentHash = minted.paymentHash;
			invoiceSource = 'minted';
			try {
				const decoded = decodeSuppliedInvoice(bolt11);
				if (
					!decoded.paymentHash.equals(paymentHash) ||
					decoded.amountMsat !== invoiceAmountMsat ||
					decoded.network !== toBeignetNetwork(this.options.network) ||
					decoded.expiresAt * 1000 - Date.now() < q.invoiceExpirySeconds * 1000
				) {
					throw new SwapError(
						'the node minted an invoice with the wrong hash, amount, network or expiry',
						'invoice'
					);
				}
				invoiceFinalCltv = decoded.minFinalCltvExpiry;
			} catch (err) {
				this.orphaned(bolt11, invoiceSource, String(err));
				throw err;
			}
		}
		const fit = submarineCltvProblem({
			currentHeight,
			refundHeight: currentHeight + q.refundDeltaBlocks,
			fundingConfirmations: q.fundingConfirmations,
			invoiceMinFinalCltv: invoiceFinalCltv,
			policy: this.policy
		});
		if (fit) {
			this.orphaned(bolt11, invoiceSource, fit);
			throw new SwapError(fit, 'cltv_unsafe');
		}

		const requestId = crypto.randomBytes(8);
		const create: swaps.ISwapSubmarineCreate = {
			requestId,
			direction: swaps.SwapWireDirection.SUBMARINE,
			paymentHash,
			refundPubkey,
			bolt11,
			onchainAmountSat: amountSat,
			maxTotalFeeSat
		};
		let ack: swaps.ISwapSubmarineCreateAck;
		try {
			ack = await exchange(this.options.link, {
				peerHex: peer,
				requestSubtype: message.BeignetCustomSubtype.SWAP_SUBMARINE_CREATE,
				requestPayload: swaps.encodeSwapSubmarineCreate(create),
				replySubtype: message.BeignetCustomSubtype.SWAP_SUBMARINE_CREATE_ACK,
				requestId,
				decode: swaps.decodeSwapSubmarineCreateAck,
				timeoutMs,
				timeoutMessage: 'provider did not answer the submarine create',
				timeoutError: swapTimeoutError
			});
		} catch (err) {
			this.orphaned(bolt11, invoiceSource, String(err));
			throw err;
		}
		let terms;
		try {
			terms = verifySubmarineAck({
				create,
				ack,
				currentHeight,
				network: this.options.network,
				policy: this.policy,
				maxTotalFeeSat
			});
			if (Date.now() >= terms.expiresAt * 1000) {
				throw new SwapError(
					'provider returned an expired funding offer',
					'deadline'
				);
			}
		} catch (err) {
			this.log('swap_ack_rejected', {
				provider: peer,
				code: err instanceof SwapError ? err.code : 'unknown',
				error: err instanceof Error ? err.message : String(err)
			});
			this.orphaned(
				bolt11,
				invoiceSource,
				err instanceof Error ? err.message : String(err)
			);
			throw err;
		}
		const record: ISubmarineSwapRecord = {
			version: 1,
			swapIdHex: ack.terms!.swapId.toString('hex'),
			providerNodeIdHex: peer,
			network: this.options.network,
			createdAt: Date.now(),
			createdHeight: currentHeight,
			paymentHashHex: paymentHash.toString('hex'),
			...(secretRef
				? { secrets: secretRef }
				: { refundPrivkeyHex: refundKey.toString('hex') }),
			refundPubkeyHex: refundPubkey.toString('hex'),
			claimPubkeyHex: terms.htlc.claimPublicKey.toString('hex'),
			refundHeight: terms.htlc.refundHeight,
			htlcAddress: terms.address,
			htlcOutputScriptHex: terms.outputScript.toString('hex'),
			onchainAmountSat: amountSat.toString(),
			invoiceAmountMsat: terms.invoiceAmountMsat.toString(),
			totalFeeSat: terms.totalFeeSat.toString(),
			minerFeeSat: terms.minerFeeSat.toString(),
			bolt11,
			invoiceExpiresAt: terms.invoiceExpiresAt,
			invoiceFinalCltv: terms.invoiceMinFinalCltv,
			invoiceSource,
			...(external ? { minInvoiceExpirySeconds: q.invoiceExpirySeconds } : {}),
			providerFundingConfirmations: terms.fundingConfirmations,
			providerExpiresAt: terms.expiresAt,
			paymentCeilingHeight: terms.paymentCeilingHeight,
			refundDestinationScriptHex: destination.toString('hex'),
			state: 'CREATED',
			updatedAt: Date.now()
		};
		const stored = this.store.insert(record);
		this.log('swap_created', {
			swapId: stored.swapIdHex,
			direction: 'submarine',
			provider: peer,
			amountSat: amountSat.toString(),
			totalFeeSat: terms.totalFeeSat.toString(),
			refundHeight: terms.htlc.refundHeight,
			address: terms.address
		});
		return this.wrap(stored);
	}

	/** A minted invoice the swap never used stays on the node: say so. */
	private orphaned(
		bolt11: string,
		source: ISubmarineSwapRecord['invoiceSource'],
		reason: string
	): void {
		if (source !== 'minted') return;
		this.log('swap_invoice_orphaned', {
			bolt11,
			reason,
			level: 'warn'
		});
	}

	/** create, fund and follow the swap to its terminal state. */
	async run(
		providerPubkeyHex: string,
		params: ISubmarineSwapCreateParams,
		runOpts: { fund?: boolean } = {}
	): Promise<ISubmarineSwapRecord> {
		const swap = await this.create(providerPubkeyHex, params);
		return swap.run(runOpts);
	}

	/**
	 * After a restart: every record is re-checked against the node and the
	 * chain. A CREATED record nothing was sent for is reported and funded
	 * only when asked (`fund: true`); one whose funding call was made and
	 * lost is reported and NEVER funded again by this call; `run: true`
	 * starts the loops for everything unresolved. A record naming a secret
	 * provider this client was not given is reported as an error and left
	 * alone: it belongs to another wallet, and nothing here could refund it.
	 */
	async resume(
		opts: { fund?: boolean; run?: boolean } = {}
	): Promise<ISubmarineResumeReport> {
		const report: ISubmarineResumeReport = {
			resumed: [],
			needsFunding: [],
			fundingUnknown: [],
			terminal: 0,
			errors: []
		};
		for (const record of this.store.restore()) {
			if (isTerminalSubmarineSwapState(record.state)) {
				report.terminal++;
				continue;
			}
			try {
				const swap = this.wrap(record);
				// A manual funding prompt also needs a recoverable refund key.
				await submarineRefundKey(record, this.options.secrets);
				// A pass first: the invoice may have settled, a funding may be
				// found (attempt txid, wallet, script scan), a refund may be due.
				await swap.tick();
				const now = swap.record();
				if (isTerminalSubmarineSwapState(now.state)) {
					report.terminal++;
					continue;
				}
				if (now.state === 'CREATED' && !now.funding) {
					if (now.fundingAttempt) {
						report.fundingUnknown.push(swap);
					} else if (
						now.invoiceSource === 'external' &&
						!now.externalDepositSeen
					) {
						// A deposit may still arrive after the offer expires. Keep
						// watching, but never prompt for a late or second payment.
						try {
							await swap.checkExternalFunding();
							report.needsFunding.push(swap);
						} catch (err) {
							if (!(err instanceof SwapError) || err.code !== 'deadline')
								throw err;
						}
					} else if (now.invoiceSource !== 'external') {
						const tip = await this.deps(false).chain.currentHeight();
						if (tip > now.refundHeight) {
							swap.markCancelled();
							report.terminal++;
							continue;
						}
						if (opts.fund && this.options.funder) {
							await swap.fund();
						} else {
							report.needsFunding.push(swap);
						}
					}
				}
				if (opts.run && !isTerminalSubmarineSwapState(swap.state))
					swap.run({ fund: false }).catch((err) =>
						this.log('swap_run_failed', {
							swapId: record.swapIdHex,
							error: String(err)
						})
					);
				report.resumed.push(swap);
			} catch (err) {
				report.errors.push({
					swapIdHex: record.swapIdHex,
					error: err instanceof Error ? err.message : String(err)
				});
			}
		}
		return report;
	}

	onChange(cb: (change: ISubmarineSwapChange) => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	/** Park every live swap; resolves once their passes in flight finished. */
	async stop(): Promise<void> {
		await Promise.all([...this.live.values()].map((swap) => swap.stop()));
	}
}

export type { RouxNetwork };
