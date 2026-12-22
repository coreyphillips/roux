/** Local regtest only. Store full signer replies and signed transactions
 * privately. Neither the provider nor a web client receives this record. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { FileStorage, WalletDataConflict } from '../../../src/storage';

export const stages = [
	'reviewed',
	'signing-sweep',
	'sweep-signed',
	'signing-close',
	'close-signed',
	'ready',
	'publishing-close',
	'waiting',
	'publishing-sweep',
	'complete'
] as const;
export type Stage = (typeof stages)[number];
export interface IBlock {
	height: number;
	hash: string;
}
export interface IDecision {
	requestId: string;
	point: string;
	binding: string;
	destination: string;
	anchor: IBlock;
}
export interface IReply {
	packet: string;
	answer: string;
}
export interface IExit extends IDecision {
	stage: Stage;
	sweep?: IReply;
	close?: IReply;
	pair?: { closeHex: string; sweepHex: string; delay: number };
	inclusion?: IBlock;
	payout?: IBlock;
}

export function fingerprint(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function block(row: IBlock): void {
	assert(
		Number.isSafeInteger(row.height) &&
			row.height > 0 &&
			/^[a-f0-9]{64}$/.test(row.hash),
		'Invalid exit block'
	);
}

export function savedReview(
	storage: FileStorage,
	requestId: string
): Pick<IDecision, 'anchor' | 'destination'> {
	const raw = storage.loadWalletData('test-exit:request:' + requestId);
	assert(raw, 'Missing exit journal');
	const row: IExit = JSON.parse(raw);
	validate(row);
	assert(
		row.requestId === requestId &&
			typeof row.destination === 'string' &&
			row.destination.length > 0
	);
	return { anchor: row.anchor, destination: row.destination };
}

function validate(row: IExit): void {
	const index = stages.indexOf(row.stage);
	assert(index >= 0 && /^[a-f0-9]{64}$/.test(row.binding));
	block(row.anchor);
	const required = (stage: Stage, field: unknown): void => {
		assert.equal(
			field !== undefined,
			index >= stages.indexOf(stage),
			'Incomplete exit record'
		);
	};
	required('sweep-signed', row.sweep);
	required('close-signed', row.close);
	required('ready', row.pair);
	required('waiting', row.inclusion);
	required('complete', row.payout);
	for (const reply of [row.close, row.sweep]) {
		if (reply !== undefined)
			assert(
				reply &&
					typeof reply.answer === 'string' &&
					reply.answer.length > 0 &&
					typeof reply.packet === 'string' &&
					reply.packet.length > 0
			);
	}
	if (row.pair !== undefined)
		assert(
			row.pair &&
				row.pair.delay === 144 &&
				row.pair.closeHex &&
				row.pair.sweepHex
		);
	if (row.inclusion !== undefined) {
		block(row.inclusion);
		assert(row.inclusion.height > row.anchor.height);
	}
	if (row.payout !== undefined) {
		block(row.payout);
		assert(row.inclusion && row.payout.height >= row.inclusion.height + 144);
	}
}

type Evidence = Partial<
	Pick<IExit, 'sweep' | 'close' | 'pair' | 'inclusion' | 'payout'>
>;
export type Advance = (stage: Stage, data?: Evidence) => Promise<void>;

const actions = [
	'reviewed',
	'signing-sweep',
	'signing-close',
	'publishing-close',
	'publishing-sweep'
] as const;

// An independent wallet-side reservation survives rollback of the owner
// file. A torn write across the two stores blocks progress conservatively.
export class ExitJournal {
	private readonly key: string;
	private readonly head: string;
	private current?: IExit;

	constructor(
		private readonly storage: FileStorage,
		private readonly wallet: FileStorage,
		private readonly decision: IDecision,
		begin: boolean
	) {
		this.key = 'test-exit:request:' + decision.requestId;
		this.head = 'test-exit:outpoint:' + decision.point;
		const raw = storage.loadWalletData(this.key);
		if (raw !== null) {
			assert(!begin, 'Exit already reviewed');
			const row: IExit = JSON.parse(raw);
			validate(row);
			for (const key of Object.keys(decision) as (keyof IDecision)[])
				assert(
					fingerprint(row[key]) === fingerprint(decision[key]),
					'Changed exit decision'
				);
			this.current = row;
		} else assert(begin, 'Missing exit journal');
		this.check();
	}
	get record(): Readonly<IExit> | undefined {
		return this.current;
	}

	private reservation(action: Stage, row?: IExit): string {
		if (action === 'reviewed') return fingerprint(this.decision);
		return fingerprint([
			this.decision,
			action,
			action !== 'signing-sweep' ? row?.sweep : null,
			action.startsWith('publishing-') ? [row?.close, row?.pair] : null,
			action === 'publishing-sweep' ? row?.inclusion : null
		]);
	}

	check(): void {
		const raw = this.current ? JSON.stringify(this.current) : null;
		assert(
			this.storage.loadWalletData(this.key) === raw &&
				this.storage.loadWalletData(this.head) ===
					(raw ? fingerprint(raw) : null),
			'Stale exit journal'
		);
		for (const action of actions) {
			const expected =
				this.current &&
				stages.indexOf(this.current.stage) >= stages.indexOf(action);
			const claim = this.wallet.loadWalletData(this.head + ':' + action);
			assert(
				claim === (expected ? this.reservation(action, this.current) : null),
				'Inconsistent wallet reservation'
			);
		}
	}

	advance(stage: Stage, data?: Evidence): void {
		this.prepare(stage, data)();
	}

	// Capture the exact comparison before either contender is released.
	// A stale process must still lose inside the atomic store operation.
	prepare(stage: Stage, data: Evidence = {}): () => void {
		this.check();
		const prior = this.current;
		assert.equal(
			stages[(prior ? stages.indexOf(prior.stage) : -1) + 1],
			stage,
			'Unexpected exit transition'
		);
		for (const key of Object.keys(data))
			assert(!prior || !(key in prior), 'Cannot replace exit evidence');
		const next: IExit = { ...(prior ?? this.decision), stage, ...data };
		validate(next);
		const old = prior ? JSON.stringify(prior) : null;
		const value = JSON.stringify(next);
		const reserve = actions.some((action) => action === stage);
		const claim = this.reservation(stage, next);
		return () => {
			let scope = 'owner';
			try {
				this.storage.commitWalletData([
					{ key: this.key, expected: old, value },
					{
						key: this.head,
						expected: old ? fingerprint(old) : null,
						value: fingerprint(value)
					}
				]);
				if (reserve) {
					scope = 'wallet';
					this.wallet.commitWalletData([
						{
							key: this.head + ':' + stage,
							expected: null,
							value: claim
						}
					]);
				}
			} catch (error) {
				if (error instanceof WalletDataConflict)
					throw new Error('Lost recovery claim in ' + scope);
				throw error;
			}
			this.current = JSON.parse(value);
			this.check();
		};
	}
}
