/**
 * Swaps against a beignet provider, the client's front door.
 *
 *   quote()            SWAP_QUOTE_REQUEST (48) -> SWAP_QUOTE (49), link only,
 *                      either direction
 *   reverse.create()   SWAP_CREATE (50) -> SWAP_CREATE_ACK (51); the ack is
 *                      verified (the contract rebuilt from OUR hash and key,
 *                      the invoice decoded, the fee and refund window inside
 *                      policy) and only then the record is persisted.
 *                      Nothing is paid here.
 *   reverse.run()      create, pay, and follow the swap to its end.
 *   reverse.resume()   after a restart: every unresolved record re-checked.
 *   submarine.*        the other direction (submarine-client.ts): our
 *                      invoice, the provider's claim key, our funding, our
 *                      refund.
 */

import crypto from 'crypto';
import { crypto as bcrypto, message, swaps } from 'beignet/lightning';
import { RouxLog, RouxNetwork, Sats, assertPubkeyHex, noopLog } from '../types';
import { IPeerLink, deliverIsolated } from '../link/types';
import { exchange } from '../link/exchange';
import {
	EphemeralStorageError,
	IWalletDataStorage,
	MemoryStorage
} from '../storage';
import { ReverseSwapStore } from './store';
import {
	checkReplyTimeout,
	requestSwapQuote,
	swapFeeCeiling,
	swapSats,
	swapTimeoutError
} from './request';
import { ReverseSwap } from './reverse';
import {
	deriveSwapSecret,
	newSwapSecretRef,
	reverseSwapSecrets
} from './secrets';
import { SubmarineSwapClient } from './submarine-client';
import {
	assertNativeSegwit,
	submarineCltvProblem,
	verifyReverseAck
} from './verify';
import {
	IReverseSwapChange,
	IReverseSwapRecord,
	ISwapChain,
	ISwapClientPolicy,
	ISwapFunder,
	ISwapInvoiceSource,
	ISwapLightningPayer,
	ISwapSecretProvider,
	SwapError,
	isTerminalReverseSwapState,
	resolvePolicy
} from './types';

export interface ISwapClientOptions {
	link: IPeerLink;
	network: RouxNetwork;
	payer?: ISwapLightningPayer;
	/** Submarine invoice lookup and optional creation. Defaults to the payer's invoice methods. */
	invoiceSource?: ISwapInvoiceSource;
	/** Sends a submarine swap's coins; omit to fund by hand (attachFunding). */
	funder?: ISwapFunder;
	chain?: ISwapChain;
	/**
	 * The host's wallet, asked for each swap's claim key, preimage and
	 * refund key. A derived record stores the provider and derivation id.
	 * Without one the record stores the secrets inline.
	 */
	secrets?: ISwapSecretProvider;
	storage?: IWalletDataStorage;
	/**
	 * Refuse to create a swap whose record would live in ephemeral storage
	 * (the default when `storage` is omitted).
	 */
	refuseEphemeralStorage?: boolean;
	policy?: Partial<ISwapClientPolicy>;
	/** Where claims go when a swap names no destination; falls back to the payer's wallet. */
	destination?: () => Promise<Buffer>;
	log?: RouxLog;
}

export interface ISwapQuoteParams {
	/** reverse: Lightning to on-chain; submarine: on-chain to Lightning. */
	direction: 'reverse' | 'submarine';
	/** On-chain amount (received for reverse, locked for submarine); 0 asks for limits only. */
	amountSat?: Sats;
	/** Check withinPolicy against the same fee ceiling you intend to use for create. */
	maxTotalFeeSat?: Sats;
	timeoutMs?: number;
}

export interface ISwapQuoteResult {
	direction: 'reverse' | 'submarine';
	accepted: boolean;
	reason?: string;
	flatFeeSat: bigint;
	feePpm: number;
	minSwapSat: bigint;
	maxSwapSat: bigint;
	refundDeltaBlocks: number;
	fundingConfirmations: number;
	invoiceExpirySeconds: number;
	/** On this amount: the fee, and the invoice the provider would mint. */
	totalFeeSat: bigint;
	minerFeeSat: bigint;
	invoiceAmountMsat: bigint;
	/** Whether create fits policy at this amount, including the fee slack for an auto-minted submarine invoice. */
	withinPolicy: boolean;
}

export interface IReverseSwapCreateParams {
	/** On-chain amount to receive (sat). */
	amountSat: Sats;
	/** The most to pay above the amount (sat); default 3% plus 1000. */
	maxTotalFeeSat?: Sats;
	/** 32-byte claim private key; random unless given. Refused with `swaps.secrets`. */
	claimKey?: Buffer;
	/** 32-byte preimage; random unless given. Refused with `swaps.secrets`. */
	preimage?: Buffer;
	/** Native-segwit output script the claim pays; default the payer's wallet. */
	destinationScript?: Buffer;
	/**
	 * Hand the invoice to another wallet. Requires an explicit destinationScript.
	 * The swap starts in PAYING and never calls a Lightning payer, even on resume.
	 * Back up the record before showing its bolt11, then monitor with swap.run().
	 */
	externalPayment?: boolean;
	timeoutMs?: number;
}

export interface IResumeReport {
	resumed: ReverseSwap[];
	needsPayment: ReverseSwap[];
	terminal: number;
	errors: Array<{ swapIdHex: string; error: string }>;
}

export class SwapClient {
	readonly reverse: ReverseSwapClient;
	readonly submarine: SubmarineSwapClient;
	/** The policy in force: SWAP_DEFAULT_POLICY with the caller's overrides. */
	readonly policy: ISwapClientPolicy;
	private readonly log: RouxLog;

	constructor(private readonly options: ISwapClientOptions) {
		this.log = options.log ?? noopLog;
		this.policy = resolvePolicy(options.policy);
		this.reverse = new ReverseSwapClient(options, this.policy, this.log);
		this.submarine = new SubmarineSwapClient(options, this.policy, this.log);
	}

	async quote(
		providerPubkeyHex: string,
		params: ISwapQuoteParams
	): Promise<ISwapQuoteResult> {
		const peer = assertPubkeyHex(providerPubkeyHex, 'provider pubkey');
		if (params.direction !== 'reverse' && params.direction !== 'submarine') {
			throw new SwapError(
				'direction must be "reverse" or "submarine"',
				'policy'
			);
		}
		const submarine = params.direction === 'submarine';
		const amountSat = swapSats(params.amountSat ?? 0, 'amountSat');
		const feeCeiling = swapFeeCeiling(amountSat, params.maxTotalFeeSat);
		const q = await requestSwapQuote(
			this.options.link,
			peer,
			submarine
				? swaps.SwapWireDirection.SUBMARINE
				: swaps.SwapWireDirection.REVERSE,
			amountSat,
			params.timeoutMs ?? this.policy.replyTimeoutMs
		);
		const fee =
			q.totalFeeSat + (submarine ? this.policy.submarineFeeSlackSat : 0n);
		let withinPolicy =
			q.accepted &&
			(amountSat === 0n ||
				(fee <= feeCeiling && (!submarine || fee < amountSat))) &&
			q.refundDeltaBlocks >= this.policy.minRefundDeltaBlocks &&
			q.refundDeltaBlocks <= this.policy.maxRefundDeltaBlocks;
		if (withinPolicy && submarine) {
			// The invoice we would mint must fit the provider's window.
			withinPolicy =
				submarineCltvProblem({
					currentHeight: 0,
					refundHeight: q.refundDeltaBlocks,
					fundingConfirmations: q.fundingConfirmations,
					invoiceMinFinalCltv: this.policy.invoiceFinalCltvBlocks,
					policy: this.policy
				}) === null &&
				q.fundingConfirmations >= 1 &&
				q.fundingConfirmations <= this.policy.maxProviderFundingConfirmations;
		}
		this.log('swap_quote', {
			provider: peer,
			direction: params.direction,
			accepted: q.accepted,
			totalFeeSat: q.totalFeeSat.toString()
		});
		return {
			direction: params.direction,
			accepted: q.accepted,
			reason: q.accepted
				? undefined
				: `${swaps.SwapRefusalReason[q.reason] ?? q.reason}${
						q.reasonText ? `: ${q.reasonText}` : ''
				  }`,
			flatFeeSat: q.flatFeeSat,
			feePpm: q.feePpm,
			minSwapSat: q.minSwapSat,
			maxSwapSat: q.maxSwapSat,
			refundDeltaBlocks: q.refundDeltaBlocks,
			fundingConfirmations: q.fundingConfirmations,
			invoiceExpirySeconds: q.invoiceExpirySeconds,
			totalFeeSat: q.totalFeeSat,
			minerFeeSat: q.minerFeeSat,
			invoiceAmountMsat: q.invoiceAmountMsat,
			withinPolicy
		};
	}

	async stop(): Promise<void> {
		await Promise.all([this.reverse.stop(), this.submarine.stop()]);
	}
}

export class ReverseSwapClient {
	private readonly store: ReverseSwapStore;
	private readonly live = new Map<string, ReverseSwap>();
	private readonly listeners = new Set<(change: IReverseSwapChange) => void>();

	constructor(
		private readonly options: ISwapClientOptions,
		private readonly policy: ISwapClientPolicy,
		private readonly log: RouxLog
	) {
		this.store = new ReverseSwapStore(options.storage ?? new MemoryStorage());
	}

	private deps(external = false): {
		payer?: ISwapLightningPayer;
		chain: ISwapChain;
	} {
		const missing = [
			!external && !this.options.payer
				? 'payer (LndPayer, ClnPayer or your own ISwapLightningPayer)'
				: null,
			!this.options.chain
				? 'chain (BitcoinCoreChain, ElectrumChain or your own ISwapChain)'
				: null
		].filter((m): m is string => m !== null);
		if (missing.length > 0) {
			throw new SwapError(
				`reverse swaps need ${missing.join(' and ')}`,
				'not_configured'
			);
		}
		return {
			payer: external ? undefined : this.options.payer,
			chain: this.options.chain!
		};
	}

	private wrap(record: IReverseSwapRecord): ReverseSwap {
		if (record.state === 'CREATED' && record.payment?.external) {
			throw new SwapError('invalid external payment record', 'storage');
		}
		if (record.network !== this.options.network) {
			throw new SwapError(
				`swap ${record.swapIdHex} belongs to ${record.network}, client uses ${this.options.network}`,
				'storage'
			);
		}
		const existing = this.live.get(record.swapIdHex);
		if (existing) return existing;
		const { payer, chain } = this.deps(record.payment?.external === true);
		const swap = new ReverseSwap(record, {
			link: this.options.link,
			payer,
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

	list(): ReverseSwap[] {
		return this.store.list().map((r) => this.wrap(r));
	}

	get(swapIdHex: string): ReverseSwap | null {
		const r = this.store.get(swapIdHex);
		return r ? this.wrap(r) : null;
	}

	/**
	 * Open a swap: verified terms, nothing paid. External invoices are
	 * reserved in the initial write, so even a crash cannot leave a CREATED
	 * record that another client might pay. Claims use the saved destination.
	 */
	async create(
		providerPubkeyHex: string,
		params: IReverseSwapCreateParams
	): Promise<ReverseSwap> {
		const peer = assertPubkeyHex(providerPubkeyHex, 'provider pubkey');
		if (
			params.externalPayment !== undefined &&
			typeof params.externalPayment !== 'boolean'
		) {
			throw new SwapError('externalPayment must be a boolean', 'policy');
		}
		const external = params.externalPayment === true;
		const { payer, chain } = this.deps(external);
		const destinationScript =
			params.destinationScript &&
			assertNativeSegwit(Buffer.from(params.destinationScript));
		if (external && !destinationScript) {
			throw new SwapError(
				'external payment requires destinationScript',
				'destination'
			);
		}
		const secrets = this.options.secrets;
		if (this.options.refuseEphemeralStorage ?? !this.options.storage) {
			throw new EphemeralStorageError(
				secrets
					? 'a reverse swap (the id its claim key and preimage derive from)'
					: 'a reverse swap (its claim key and preimage)'
			);
		}
		const amountSat = swapSats(params.amountSat, 'amountSat');
		if (amountSat <= 0n)
			throw new SwapError('amountSat must be positive', 'policy');
		const maxTotalFeeSat = swapFeeCeiling(amountSat, params.maxTotalFeeSat);
		if (
			secrets &&
			(params.preimage !== undefined || params.claimKey !== undefined)
		) {
			throw new SwapError(
				'With swaps.secrets, the provider must derive both the claim key and the preimage',
				'policy'
			);
		}
		// The payment hash and public key go out before the provider assigns a swap id.
		const ref = secrets && newSwapSecretRef(secrets);
		const preimage = ref
			? await deriveSwapSecret(secrets!, ref.idHex, 'preimage')
			: Buffer.from(params.preimage ?? crypto.randomBytes(32));
		if (preimage.length !== 32)
			throw new SwapError('preimage must be 32 bytes', 'policy');
		const claimKey = ref
			? await deriveSwapSecret(secrets!, ref.idHex, 'claim')
			: Buffer.from(params.claimKey ?? crypto.randomBytes(32));
		if (!bcrypto.isValidPrivateKey(claimKey))
			throw new SwapError('claimKey is not a valid scalar', 'policy');
		const paymentHash = crypto.createHash('sha256').update(preimage).digest();
		if (this.store.has(paymentHash.toString('hex'))) {
			throw new SwapError(
				'a swap with this payment hash already exists',
				'state'
			);
		}
		const claimPubkey = bcrypto.getPublicKey(claimKey);
		const timeoutMs = checkReplyTimeout(
			params.timeoutMs ?? this.policy.replyTimeoutMs
		);
		let destination: Buffer;
		if (destinationScript) {
			destination = destinationScript;
		} else if (this.options.destination) {
			destination = assertNativeSegwit(await this.options.destination());
		} else if (payer?.newDestinationScript) {
			destination = assertNativeSegwit(await payer.newDestinationScript());
		} else {
			throw new SwapError(
				'no claim destination: pass destinationScript or a payer that hands out addresses',
				'destination'
			);
		}
		const currentHeight = await chain.currentHeight();
		if (!Number.isSafeInteger(currentHeight) || currentHeight < 1)
			throw new SwapError('chain height unknown', 'not_configured');

		const requestId = crypto.randomBytes(8);
		const create: swaps.ISwapCreate = {
			requestId,
			direction: swaps.SwapWireDirection.REVERSE,
			paymentHash,
			claimPubkey,
			onchainAmountSat: amountSat,
			maxTotalFeeSat
		};
		const ack = await exchange(this.options.link, {
			peerHex: peer,
			requestSubtype: message.BeignetCustomSubtype.SWAP_CREATE,
			requestPayload: swaps.encodeSwapCreate(create),
			replySubtype: message.BeignetCustomSubtype.SWAP_CREATE_ACK,
			requestId,
			decode: swaps.decodeSwapCreateAck,
			timeoutMs,
			timeoutMessage: 'provider did not answer the swap create',
			timeoutError: swapTimeoutError
		});
		let terms;
		try {
			terms = verifyReverseAck({
				create,
				ack,
				currentHeight,
				network: this.options.network,
				policy: this.policy,
				maxTotalFeeSat
			});
			if (Date.now() >= terms.invoiceExpiresAt * 1000) {
				throw new SwapError('provider returned an expired invoice', 'deadline');
			}
		} catch (err) {
			this.log('swap_ack_rejected', {
				provider: peer,
				code: err instanceof SwapError ? err.code : 'unknown',
				error: err instanceof Error ? err.message : String(err)
			});
			throw err;
		}
		const record: IReverseSwapRecord = {
			version: 1,
			swapIdHex: ack.terms!.swapId.toString('hex'),
			providerNodeIdHex: peer,
			network: this.options.network,
			createdAt: Date.now(),
			createdHeight: currentHeight,
			paymentHashHex: paymentHash.toString('hex'),
			// Either the record carries the secrets or it names what derives them.
			...(ref
				? { secrets: ref }
				: {
						preimageHex: preimage.toString('hex'),
						claimPrivkeyHex: claimKey.toString('hex')
				  }),
			claimPubkeyHex: claimPubkey.toString('hex'),
			refundPubkeyHex: terms.htlc.refundPublicKey.toString('hex'),
			refundHeight: terms.htlc.refundHeight,
			htlcAddress: terms.address,
			htlcOutputScriptHex: terms.outputScript.toString('hex'),
			onchainAmountSat: amountSat.toString(),
			invoiceAmountMsat: terms.invoiceAmountMsat.toString(),
			totalFeeSat: terms.totalFeeSat.toString(),
			minerFeeSat: ack.terms!.minerFeeSat.toString(),
			bolt11: ack.terms!.bolt11,
			invoiceExpiresAt: terms.invoiceExpiresAt,
			providerFundingConfirmations: ack.terms!.fundingConfirmations,
			destinationScriptHex: destination.toString('hex'),
			state: 'CREATED',
			updatedAt: Date.now()
		};
		if (external) {
			await reverseSwapSecrets(record, secrets);
			const tip = await chain.currentHeight();
			if (!Number.isSafeInteger(tip) || tip < 1)
				throw new SwapError('chain height unknown', 'not_configured');
			if (
				Date.now() >= record.invoiceExpiresAt * 1000 ||
				tip + this.policy.minFundingConfirmations >=
					record.refundHeight - this.policy.claimSafetyBlocks
			) {
				throw new SwapError(
					'insufficient time to pay and claim this swap',
					'deadline'
				);
			}
			record.state = 'PAYING';
			record.payment = {
				startedAt: Date.now(),
				status: 'pending',
				external: true
			};
		}
		const stored = this.store.insert(record);
		this.log('swap_created', {
			swapId: stored.swapIdHex,
			provider: peer,
			amountSat: amountSat.toString(),
			totalFeeSat: terms.totalFeeSat.toString(),
			refundHeight: terms.htlc.refundHeight,
			address: terms.address
		});
		return this.wrap(stored);
	}

	/** create, pay and follow the swap to its terminal state. */
	async run(
		providerPubkeyHex: string,
		params: IReverseSwapCreateParams,
		payOpts: { maxFeeSat?: bigint } = {}
	): Promise<IReverseSwapRecord> {
		const swap = await this.create(providerPubkeyHex, params);
		return swap.run(payOpts);
	}

	/**
	 * After a restart: every record is re-checked against the node and the
	 * chain. A CREATED record whose payment the node knows nothing about is
	 * reported, and paid only when asked (`pay: true`); `run: true` starts
	 * the loops for everything unresolved. A record naming a secret provider
	 * this client was not given is reported as an error and left alone: it
	 * belongs to another wallet, and nothing here could claim it.
	 */
	async resume(
		opts: { pay?: boolean; run?: boolean } = {}
	): Promise<IResumeReport> {
		const report: IResumeReport = {
			resumed: [],
			needsPayment: [],
			terminal: 0,
			errors: []
		};
		for (const record of this.store.restore()) {
			if (isTerminalReverseSwapState(record.state)) {
				report.terminal++;
				continue;
			}
			try {
				const swap = this.wrap(record);
				await reverseSwapSecrets(record, this.options.secrets);
				if (record.state === 'CREATED') {
					const { payer, chain } = this.deps();
					const known = await payer!.trackPayment(
						Buffer.from(record.paymentHashHex, 'hex')
					);
					const tip = await chain.currentHeight();
					if (known.status === 'unknown') {
						if (
							tip >= record.refundHeight - this.policy.claimSafetyBlocks ||
							Date.now() >= record.invoiceExpiresAt * 1000
						) {
							swap.markExpired();
							report.terminal++;
							continue;
						}
						if (opts.pay) {
							// Hold invoices resolve after the claim. Keep reconciliation running.
							swap.pay().catch((err) =>
								this.log('swap_pay_failed', {
									swapId: record.swapIdHex,
									error: String(err)
								})
							);
						} else {
							report.needsPayment.push(swap);
							continue;
						}
					} else {
						// Crashed between the record and the PAYING mark.
						swap.adoptPayment(known);
					}
				}
				await swap.tick();
				if (opts.run && !isTerminalReverseSwapState(swap.state))
					swap.run().catch((err) =>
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

	/**
	 * Watch persisted progress, including wallet receipts and provider settlement
	 * reports while a Bitcoin claim is still confirming. Returns the unsubscribe.
	 */
	onChange(cb: (change: IReverseSwapChange) => void): () => void {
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
