/**
 * ISwapChain over any beignet IChainBackend (an ElectrumBackend a host
 * built with its own Electrum client, or a backend of its own). This
 * adapter never constructs an Electrum client, so roux pulls in no
 * Electrum dependency; it only speaks the backend's script-hash shape.
 */

import crypto from 'crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { chain } from 'beignet/lightning';
import { ISwapChain, ISwapChainOutput, ISwapFundingCandidate } from './types';

function scriptHash(script: Buffer): string {
	return crypto
		.createHash('sha256')
		.update(script)
		.digest()
		.reverse()
		.toString('hex');
}

/** Older Beignet backends do not offer per-listener cleanup. */
interface IElectrumBackend extends chain.IChainBackend {
	watchScriptHash?(hash: string, onChange: () => void): Promise<() => void>;
}

export class ElectrumChain implements ISwapChain {
	private tip: number | undefined;
	private subscribed: Promise<void> | null = null;
	readonly watchOutput?: ISwapChain['watchOutput'];

	constructor(private readonly backend: IElectrumBackend) {
		const watch = backend.watchScriptHash?.bind(backend);
		if (watch) {
			this.watchOutput = (script, onChange): Promise<() => void> =>
				watch(scriptHash(script), onChange);
		}
	}

	private async ensureTip(): Promise<void> {
		if (!this.subscribed) {
			this.subscribed = this.backend
				.subscribeToHeaders((height) => {
					this.tip = height;
				})
				.catch((err) => {
					this.subscribed = null;
					throw err;
				});
		}
		await this.subscribed;
	}

	async currentHeight(): Promise<number> {
		await this.ensureTip();
		if (this.tip === undefined)
			throw new Error('Electrum has not reported a chain tip');
		return this.tip;
	}

	async getTransaction(txidHex: string): Promise<Buffer | null> {
		try {
			const raw = await this.backend.getTransaction(txidHex);
			if (bitcoin.Transaction.fromBuffer(raw).getId() !== txidHex) return null;
			return raw;
		} catch (err) {
			if (err instanceof chain.ChainBackendUnavailableError) throw err;
			return null;
		}
	}

	async getOutput(
		txidHex: string,
		vout: number
	): Promise<ISwapChainOutput | null> {
		const raw = await this.getTransaction(txidHex);
		if (!raw) return null;
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const out = tx.outs[vout];
		if (!out) return null;
		const hash = scriptHash(out.script);
		const tip = await this.currentHeight();
		if (this.backend.listUnspent) {
			const coins = await this.backend.listUnspent(hash);
			const coin = coins.find(
				(c) => c.txid === txidHex && c.outputIndex === vout
			);
			if (!coin) return null;
			return {
				valueSat: BigInt(coin.valueSat),
				script: out.script,
				confirmations: confirmationsAt(tip, coin.height),
				height: coin.height
			};
		}
		const history = await this.backend.getScriptHashHistory(hash);
		const own = history.find((h) => h.txid === txidHex);
		if (!own) return null;
		const fundingHash = tx.getHash();
		for (const entry of history) {
			if (entry.txid === txidHex) continue;
			const spender = await this.getTransaction(entry.txid);
			if (!spender)
				throw new Error(
					`Cannot verify unspent output without history transaction ${entry.txid}`
				);
			const spends = bitcoin.Transaction.fromBuffer(spender).ins.some(
				(i) => i.hash.equals(fundingHash) && i.index === vout
			);
			if (spends) return null;
		}
		return {
			valueSat: BigInt(out.value),
			script: out.script,
			confirmations: confirmationsAt(tip, own.height),
			height: own.height
		};
	}

	async findOutputs(outputScript: Buffer): Promise<ISwapFundingCandidate[]> {
		const hash = scriptHash(outputScript);
		if (this.backend.listUnspent) {
			const coins = await this.backend.listUnspent(hash);
			return coins.map((c) => ({
				txidHex: c.txid,
				vout: c.outputIndex,
				valueSat: BigInt(c.valueSat),
				height: c.height
			}));
		}
		const out: ISwapFundingCandidate[] = [];
		for (const entry of await this.backend.getScriptHashHistory(hash)) {
			const raw = await this.getTransaction(entry.txid);
			if (!raw) continue;
			bitcoin.Transaction.fromBuffer(raw).outs.forEach((o, vout) => {
				if (o.script.equals(outputScript)) {
					out.push({
						txidHex: entry.txid,
						vout,
						valueSat: BigInt(o.value),
						height: entry.height
					});
				}
			});
		}
		return out;
	}

	async findSpender(
		txidHex: string,
		vout: number,
		outputScript: Buffer
	): Promise<string | null> {
		const hash = scriptHash(outputScript);
		const fundingHash = Buffer.from(txidHex, 'hex').reverse();
		for (const entry of await this.backend.getScriptHashHistory(hash)) {
			if (entry.txid === txidHex) continue;
			const raw = await this.getTransaction(entry.txid);
			if (!raw) continue;
			const spends = bitcoin.Transaction.fromBuffer(raw).ins.some(
				(i) => i.hash.equals(fundingHash) && i.index === vout
			);
			if (spends) return entry.txid;
		}
		return null;
	}

	async confirmations(txidHex: string): Promise<number | null> {
		const raw = await this.getTransaction(txidHex);
		if (!raw) return null;
		const tx = bitcoin.Transaction.fromBuffer(raw);
		const tip = await this.currentHeight();
		for (const out of tx.outs) {
			const history = await this.backend.getScriptHashHistory(
				scriptHash(out.script)
			);
			const own = history.find((h) => h.txid === txidHex);
			if (own) return confirmationsAt(tip, own.height);
		}
		return null;
	}

	async broadcast(rawHex: string): Promise<string> {
		return this.backend.broadcastTransaction(rawHex);
	}
}

function confirmationsAt(tip: number, height: number): number {
	return height > 0 ? Math.max(0, tip - height + 1) : 0;
}
