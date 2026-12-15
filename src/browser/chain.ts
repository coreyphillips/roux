/// <reference lib="dom" />

/** Browser fetch transport and a chain source for a trusted Esplora instance. */

import { directFunding } from 'beignet/lightning';
import { address, networks, Transaction } from 'bitcoinjs-lib';
import { RouxNetwork, toBeignetNetwork } from '../types';
import type {
	ISwapChain,
	ISwapChainOutput,
	ISwapFundingCandidate
} from '../swaps/types';

export class BrowserHttpError extends Error {
	constructor(readonly status: number) {
		super(`Request failed (HTTP ${status})`);
	}
}

/** Disallow redirects and ambient browser credentials, even on loopback. */
export class BrowserEndpoint {
	private readonly base: string;
	private readonly active = new Set<AbortController>();
	private closed = false;
	#macaroon?: string;

	constructor(url: string, network: RouxNetwork, macaroon?: string) {
		const parsed = new URL(url);
		const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(
			parsed.hostname
		);
		const localTest =
			network === 'regtest' && loopback && parsed.protocol === 'http:';
		if (
			(parsed.protocol !== 'https:' && !localTest) ||
			parsed.username ||
			parsed.password ||
			parsed.href.includes('?') ||
			parsed.href.includes('#')
		) {
			throw new Error(
				'Use an HTTPS endpoint without credentials, query or fragment'
			);
		}
		this.base = parsed.href.replace(/\/+$/, '');
		this.#macaroon = macaroon;
	}

	async text(
		path: string,
		payload?: string | object,
		timeout = 15_000
	): Promise<string> {
		if (this.closed) throw new Error('Endpoint closed');
		const headers: Record<string, string> = {};
		if (this.#macaroon) headers['Grpc-Metadata-macaroon'] = this.#macaroon;
		const post = payload !== undefined;
		if (post)
			headers['Content-Type'] =
				typeof payload === 'string' ? 'text/plain' : 'application/json';
		const controller = new AbortController();
		this.active.add(controller);
		const timer = setTimeout(() => controller.abort(), timeout);
		try {
			const res = await fetch(this.base + path, {
				method: post ? 'POST' : 'GET',
				body: typeof payload === 'string' ? payload : JSON.stringify(payload),
				headers,
				signal: controller.signal,
				redirect: 'error',
				credentials: 'omit',
				referrerPolicy: 'no-referrer',
				cache: 'no-store'
			});
			if (!res.ok) throw new BrowserHttpError(res.status);
			return (await res.text()).trim();
		} catch (error) {
			if (error instanceof BrowserHttpError) throw error;
			throw new Error(
				'Endpoint unavailable. Check connectivity, TLS and CORS.'
			);
		} finally {
			clearTimeout(timer);
			this.active.delete(controller);
		}
	}

	async json<T>(path: string, payload?: object, timeout?: number): Promise<T> {
		const text = await this.text(path, payload, timeout);
		try {
			return JSON.parse(text) as T;
		} catch {
			throw new Error('Endpoint returned invalid JSON');
		}
	}

	close(): void {
		this.closed = true;
		this.#macaroon = undefined;
		for (const controller of this.active) controller.abort();
	}
}

function txid(value: string): string {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
		throw new Error('Invalid transaction ID');
	}
	return value;
}

function index(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
		throw new Error('Invalid output index or block height');
	}
	return value;
}

function decode(hex: string): Transaction {
	if (!hex || hex.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(hex)) {
		throw new Error('Invalid raw transaction');
	}
	return Transaction.fromHex(hex);
}

interface IChainStatus {
	confirmed: boolean;
	block_height: number;
	block_hash: string;
}

/**
 * The host must trust the selected server for chain membership and depth.
 * Validate the network, transaction bytes and outpoints before using them.
 */
export class EsploraChain implements ISwapChain {
	private readonly http: BrowserEndpoint;
	private verified?: Promise<void>;
	constructor(
		url: string,
		private readonly network: RouxNetwork
	) {
		this.http = new BrowserEndpoint(url, network);
	}

	async verifyNetwork(): Promise<void> {
		if (!this.verified) {
			const genesis = directFunding.chainHashForNetwork(
				toBeignetNetwork(this.network)
			);
			const expected = Buffer.from(genesis).reverse().toString('hex');
			this.verified = this.http
				.text('/block-height/0')
				.then((hash) => {
					if (hash !== expected) throw new Error('Esplora network mismatch');
				})
				.catch((error) => {
					this.verified = undefined;
					throw error;
				});
		}
		await this.verified;
	}

	async currentHeight(): Promise<number> {
		await this.verifyNetwork();
		const text = await this.http.text('/blocks/tip/height');
		if (!/^\d+$/.test(text)) throw new Error('Invalid chain height');
		return index(Number(text));
	}

	async getTransaction(id: string): Promise<Buffer | null> {
		await this.verifyNetwork();
		try {
			const raw = await this.http.text(`/tx/${txid(id)}/hex`);
			if (decode(raw).getId() !== id)
				throw new Error('Transaction ID mismatch');
			return Buffer.from(raw, 'hex');
		} catch (error) {
			if (error instanceof BrowserHttpError && error.status === 404)
				return null;
			throw error;
		}
	}

	private async depth(
		id: string
	): Promise<{ height: number; confirmations: number }> {
		const status = await this.http.json<IChainStatus>(`/tx/${txid(id)}/status`);
		if (status.confirmed === false) return { height: 0, confirmations: 0 };
		if (
			status.confirmed !== true ||
			!status.block_height ||
			!/^[a-f0-9]{64}$/.test(status.block_hash)
		) {
			throw new Error('Invalid transaction status');
		}
		const height = index(status.block_height);
		const [tip, hash] = await Promise.all([
			this.currentHeight(),
			this.http.text('/block-height/' + height)
		]);
		if (height > tip || hash !== status.block_hash)
			throw new Error('Inconsistent chain status');
		return { height, confirmations: tip - height + 1 };
	}

	private async outspend(id: string, vout: number): Promise<string | null> {
		const spent = await this.http.json<{ spent: boolean; txid: string }>(
			`/tx/${txid(id)}/outspend/${index(vout)}`
		);
		if (spent.spent === true) return txid(spent.txid);
		if (spent.spent !== false || spent.txid != null)
			throw new Error('Invalid outspend status');
		return null;
	}

	async getOutput(id: string, vout: number): Promise<ISwapChainOutput | null> {
		const raw = await this.getTransaction(id);
		if (!raw) return null;
		const output = Transaction.fromBuffer(raw).outs[index(vout)];
		if (!output || (await this.outspend(id, vout))) return null;
		return {
			valueSat: BigInt(output.value),
			script: output.script,
			...(await this.depth(id))
		};
	}

	private scriptAddress(script: Buffer): string {
		const network =
			this.network === 'mainnet'
				? networks.bitcoin
				: this.network === 'regtest'
				? networks.regtest
				: networks.testnet;
		return address.fromOutputScript(script, network);
	}

	/** Recent activity for a single-use swap script, including spent deposits.
	 * These are discovery hints. Swaps check raw transaction bytes, outpoints
	 * and witnesses before accepting any resolution.
	 */
	async findFundingHistory(script: Buffer): Promise<ISwapFundingCandidate[]> {
		await this.verifyNetwork();
		const txs = await this.http.json<
			Array<{
				txid: string;
				status: IChainStatus;
				vout: Array<{ scriptpubkey: string; value: number }>;
			}>
		>(`/address/${this.scriptAddress(script)}/txs`);
		const outputs: ISwapFundingCandidate[] = [];
		const hex = script.toString('hex');
		for (const tx of txs) {
			for (const [vout, output] of tx.vout.entries()) {
				if (output.scriptpubkey !== hex) continue;
				if (!Number.isSafeInteger(output.value) || output.value < 0)
					throw new Error('Invalid historical funding value');
				outputs.push({
					txidHex: txid(tx.txid),
					vout,
					valueSat: BigInt(output.value),
					height: tx.status.confirmed ? index(tx.status.block_height) : 0
				});
			}
		}
		return outputs;
	}

	async findOutputs(script: Buffer): Promise<ISwapFundingCandidate[]> {
		await this.verifyNetwork();
		const addr = this.scriptAddress(script);
		const coins = await this.http.json<
			Array<{ txid: string; vout: number; value: number }>
		>(`/address/${addr}/utxo`);
		const outputs: ISwapFundingCandidate[] = [];
		for (const coin of coins) {
			const output = await this.getOutput(coin.txid, coin.vout);
			if (!output) continue;
			if (
				!output.script.equals(script) ||
				!Number.isSafeInteger(coin.value) ||
				output.valueSat !== BigInt(coin.value)
			) {
				throw new Error('Inconsistent funding output');
			}
			outputs.push({
				txidHex: coin.txid,
				vout: coin.vout,
				valueSat: output.valueSat,
				height: output.height
			});
		}
		return outputs;
	}

	async findSpender(
		id: string,
		vout: number,
		script: Buffer
	): Promise<string | null> {
		const raw = await this.getTransaction(id);
		if (!raw) return null;
		const funding = Transaction.fromBuffer(raw);
		if (!funding.outs[index(vout)]?.script.equals(script))
			throw new Error('Unexpected funding script');
		const spender = await this.outspend(id, vout);
		if (!spender) return null;
		const bytes = await this.getTransaction(spender);
		if (
			!bytes ||
			!Transaction.fromBuffer(bytes).ins.some(
				(input) => input.index === vout && input.hash.equals(funding.getHash())
			)
		) {
			throw new Error('Invalid spending transaction');
		}
		return spender;
	}

	async confirmations(id: string): Promise<number | null> {
		if (!(await this.getTransaction(id))) return null;
		return (await this.depth(id)).confirmations;
	}

	async broadcast(rawHex: string): Promise<string> {
		const expected = decode(rawHex).getId();
		await this.verifyNetwork();
		const id = await this.http.text('/tx', rawHex);
		if (id !== expected) throw new Error('Broadcast transaction ID mismatch');
		return id;
	}

	async estimateFeeRateSatPerVb(target: number): Promise<number | null> {
		await this.verifyNetwork();
		try {
			const rates =
				await this.http.json<Record<string, number>>('/fee-estimates');
			const rate = rates[target];
			return Number.isFinite(rate) && rate > 0 ? rate : null;
		} catch {
			// A missing estimate falls back to the wallet's configured policy.
			return null;
		}
	}

	close(): void {
		this.http.close();
	}
}
