/** LND REST over fetch. The macaroon is session-only and never goes into storage. */
import { crypto, Transaction } from 'bitcoinjs-lib';
import { assertPubkeyHex, RouxNetwork } from '../types';
import { toOutputScript } from '../swaps/verify';
import type {
	ISwapCreateInvoiceParams,
	ISwapCreatedInvoice,
	ISwapFunder,
	ISwapInvoiceSource,
	ISwapInvoiceStatus,
	ISwapLightningPayer,
	ISwapPaymentStatus
} from '../swaps/types';
import { BrowserEndpoint, BrowserHttpError } from './chain';

export interface IBrowserLndWalletOptions {
	url: string;
	network: RouxNetwork;
	macaroonHex: string;
	/** Pin this identity when reconnecting to a saved ledger. */
	expectedNodeIdHex?: string;
}

interface IInvoice {
	r_hash: string;
	state: string;
	preimage_released?: boolean;
	r_preimage?: string;
	creation_date?: string;
	expiry?: string;
	htlcs?: Array<{ state: string }>;
}

interface IPayment {
	payment_hash: string;
	status: string;
	payment_preimage?: string;
}

interface ITransaction {
	tx_hash: string;
	label?: string;
	raw_tx_hex?: string;
	output_details?: Array<{ address?: string; output_index?: number | string }>;
}

function hash(value: string, encoding: 'base64' | 'hex'): Buffer {
	const bytes = Buffer.from(value, encoding);
	if (bytes.length !== 32 || bytes.toString(encoding) !== value) {
		throw new Error('Invalid 32-byte LND response');
	}
	return bytes;
}

function invoiceState(inv: IInvoice, paymentHash: Buffer): ISwapInvoiceStatus {
	if (!hash(inv.r_hash, 'base64').equals(paymentHash))
		throw new Error('Invoice hash mismatch');
	if (inv.state === 'SETTLED') {
		const preimage = inv.r_preimage
			? hash(inv.r_preimage, 'base64')
			: undefined;
		if (preimage && !crypto.sha256(preimage).equals(paymentHash))
			throw new Error('Invalid invoice preimage');
		return { state: 'settled', preimage, htlcsInFlight: 0 };
	}
	// Fail closed on unrecognized HTLC states, including newer LND states
	// where the preimage was released but settlement is not yet final.
	const active = (inv.htlcs ?? []).filter(
		(h) => h.state !== 'CANCELED' && h.state !== 'SETTLED'
	);
	if (
		inv.state === 'ACCEPTED' ||
		inv.state === 'PENDING_SETTLE' ||
		active.length ||
		inv.preimage_released ||
		inv.htlcs?.some((h) => h.state === 'SETTLED')
	) {
		return { state: 'accepted', htlcsInFlight: Math.max(1, active.length) };
	}
	if (inv.state === 'CANCELED') return { state: 'cancelled', htlcsInFlight: 0 };
	if (inv.state !== 'OPEN') return { state: 'unknown' };
	const deadline = (Number(inv.creation_date) + Number(inv.expiry)) * 1000;
	if (!Number.isSafeInteger(deadline) || deadline <= 0)
		return { state: 'unknown' };
	return {
		state: deadline <= Date.now() ? 'expired' : 'open',
		htlcsInFlight: 0
	};
}

export class BrowserLndWallet
	implements ISwapLightningPayer, ISwapInvoiceSource, ISwapFunder
{
	private readonly http: BrowserEndpoint;
	private readonly network: RouxNetwork;
	private identity?: string;
	private connected = false;

	constructor(options: IBrowserLndWalletOptions) {
		this.network = options.network;
		if (
			!options.macaroonHex ||
			options.macaroonHex.length % 2 !== 0 ||
			!/^[a-f0-9]+$/i.test(options.macaroonHex)
		) {
			throw new Error('Expected a hex LND macaroon');
		}
		if (options.expectedNodeIdHex !== undefined) {
			this.identity = assertPubkeyHex(
				options.expectedNodeIdHex,
				'LND identity'
			);
		}
		this.http = new BrowserEndpoint(
			options.url,
			options.network,
			options.macaroonHex
		);
	}

	async connect(): Promise<string> {
		const info = await this.http.json<{
			identity_pubkey: string;
			chains: Array<{ network: string; chain?: string }>;
		}>('/v1/getinfo');
		const node = assertPubkeyHex(info.identity_pubkey, 'LND identity');
		if (this.identity && this.identity !== node) {
			this.connected = false;
			throw new Error('LND identity mismatch');
		}
		if (
			info.chains?.length !== 1 ||
			info.chains[0].network !== this.network ||
			(info.chains[0].chain && info.chains[0].chain !== 'bitcoin')
		) {
			this.connected = false;
			throw new Error('LND network mismatch');
		}
		this.identity = node;
		this.connected = true;
		return node;
	}

	private async ready(): Promise<void> {
		if (!this.connected) await this.connect();
	}

	async newDestinationScript(): Promise<Buffer> {
		await this.ready();
		const { address } = await this.http.json<{ address: string }>(
			'/v1/newaddress?type=WITNESS_PUBKEY_HASH'
		);
		return toOutputScript(address, this.network);
	}

	async payInvoice(
		bolt11: string,
		opts: { maxFeeSat: bigint; timeoutSeconds: number }
	): Promise<ISwapPaymentStatus> {
		await this.connect();
		// Like LndPayer, let the synchronous send wait through the hold.
		const response = await this.http.json<{
			payment_error?: string;
			payment_preimage?: string;
		}>(
			'/v1/channels/transactions',
			{
				payment_request: bolt11,
				fee_limit: { fixed: opts.maxFeeSat.toString() },
				allow_self_payment: false
			},
			24 * 60 * 60 * 1000
		);
		if (response.payment_error) return { status: 'failed' };
		if (!response.payment_preimage) return { status: 'unknown' };
		return {
			status: 'succeeded',
			preimage: hash(response.payment_preimage, 'base64')
		};
	}

	async trackPayment(paymentHash: Buffer): Promise<ISwapPaymentStatus> {
		await this.ready();
		const wanted = paymentHash.toString('hex');
		let offset = 0n;
		for (;;) {
			const page = await this.http.json<{
				payments: IPayment[];
				first_index_offset: string;
			}>(
				'/v1/payments?include_incomplete=true&reversed=true&max_payments=100&index_offset=' +
					offset
			);
			const match = page.payments.find((p) => p.payment_hash === wanted);
			if (match) {
				if (match.status === 'FAILED') return { status: 'failed' };
				if (match.status !== 'SUCCEEDED') return { status: 'pending' };
				const preimage = match.payment_preimage
					? hash(match.payment_preimage, 'hex')
					: undefined;
				if (preimage && !crypto.sha256(preimage).equals(paymentHash))
					throw new Error('Invalid payment preimage');
				return { status: 'succeeded', preimage };
			}
			if (!page.payments.length) return { status: 'unknown' };
			const next = BigInt(page.first_index_offset);
			if (next < 1n || (offset && next >= offset))
				throw new Error('Invalid payment history cursor');
			if (next === 1n) return { status: 'unknown' };
			offset = next;
		}
	}

	async createInvoice(
		params: ISwapCreateInvoiceParams
	): Promise<ISwapCreatedInvoice> {
		await this.connect();
		const result = await this.http.json<{
			r_hash: string;
			payment_request: string;
		}>('/v1/invoices', {
			value_msat: params.amountMsat.toString(),
			memo: params.description,
			expiry: String(params.expirySeconds),
			cltv_expiry: String(params.minFinalCltvExpiry),
			private: false
		});
		if (!result.payment_request)
			throw new Error('LND did not return an invoice');
		return {
			bolt11: result.payment_request,
			paymentHash: hash(result.r_hash, 'base64')
		};
	}

	async lookupInvoice(paymentHash: Buffer): Promise<ISwapInvoiceStatus> {
		await this.ready();
		try {
			const inv = await this.http.json<IInvoice>(
				'/v1/invoice/' + paymentHash.toString('hex')
			);
			return invoiceState(inv, paymentHash);
		} catch (error) {
			if (error instanceof BrowserHttpError && error.status === 404)
				return { state: 'unknown' };
			throw error;
		}
	}

	async fund(
		address: string,
		amountSat: bigint,
		opts: { label: string; feeRateSatPerVb?: number }
	): Promise<{ txidHex: string }> {
		toOutputScript(address, this.network);
		if (amountSat <= 0n) throw new Error('Funding amount must be positive');
		const rate = opts.feeRateSatPerVb;
		if (rate !== undefined && (!Number.isFinite(rate) || rate <= 0))
			throw new Error('Invalid funding fee rate');
		await this.connect();
		const result = await this.http.json<{ txid: string }>('/v1/transactions', {
			addr: address,
			amount: amountSat.toString(),
			label: opts.label,
			min_confs: 1,
			spend_unconfirmed: false,
			sat_per_vbyte: rate !== undefined ? String(Math.ceil(rate)) : undefined
		});
		return { txidHex: hash(result.txid, 'hex').toString('hex') };
	}

	async findFunding(
		address: string,
		label: string
	): Promise<{ txidHex: string; vout: number } | null> {
		await this.ready();
		const script = toOutputScript(address, this.network);
		const result = await this.http.json<{ transactions: ITransaction[] }>(
			'/v1/transactions?start_height=0&end_height=-1'
		);
		for (const tx of result.transactions) {
			const detail = tx.output_details?.find((row) => row.address === address);
			if (!detail && tx.label !== label) continue;
			const txidHex = hash(tx.tx_hash, 'hex').toString('hex');
			if (tx.raw_tx_hex) {
				const raw = Transaction.fromHex(tx.raw_tx_hex);
				if (raw.getId() !== txidHex)
					throw new Error('Funding transaction ID mismatch');
				const vout = raw.outs.findIndex((out) => out.script.equals(script));
				if (vout >= 0) return { txidHex, vout };
			} else if (detail?.output_index != null) {
				// A hint only. SubmarineSwap independently verifies the bytes.
				const vout = Number(detail.output_index);
				if (Number.isSafeInteger(vout) && vout >= 0) return { txidHex, vout };
			}
		}
		return null;
	}

	close(): void {
		this.connected = false;
		this.http.close();
	}
}
