/** Owner-only journal. No wallet RPC is issued by this module. */
import {
	IWalletChange,
	IWalletDataStorage,
	WalletDataConflict,
	isEphemeralStorage
} from '../storage';
import type { IRecoveryRecord } from './lnd-recovery';
import type {
	ILndRegtestRecoveryStatus,
	ISelfFundingTerms
} from './lnd-self-funding';

const prefix = 'lnd-self-funding:';
const indexKey = prefix + 'requests';
const digest = /^[0-9a-f]{64}$/;
const steps = [
	'reserved',
	'signing',
	'signed',
	'publishing',
	'submitted'
] as const;

export interface IFundingAttempt {
	state: (typeof steps)[number];
	txid: string;
	feeSat: number;
	terms: ISelfFundingTerms;
	hex?: string;
	recovery?: IRecoveryRecord;
}

function requestKey(requestId: string): string {
	if (typeof requestId !== 'string' || !digest.test(requestId))
		throw new Error('Invalid local request ID');
	return prefix + 'request:' + requestId;
}

function coinKey(point: string): string {
	return prefix + 'coin:' + point;
}

function requestIds(raw: string | null): string[] {
	if (raw === null) return [];
	const ids = JSON.parse(raw);
	if (
		!Array.isArray(ids) ||
		ids.some((id) => typeof id !== 'string' || !digest.test(id)) ||
		new Set(ids).size !== ids.length
	)
		throw new Error('Invalid self-funding request index');
	return ids;
}

function extendsIndex(before: string, after: string | null): boolean {
	const expected = requestIds(before);
	const actual = requestIds(after);
	return (
		actual.length > expected.length &&
		expected.every((id, i) => actual[i] === id)
	);
}

function commit(storage: IWalletDataStorage, changes: IWalletChange[]): void {
	if (isEphemeralStorage(storage) || !storage.commitWalletData)
		throw new Error('Self-funding needs durable atomic storage');
	storage.commitWalletData(changes);
	for (const { key, value } of changes) {
		const stored = storage.loadWalletData(key);
		if (stored === value) continue;
		// An unrelated coin may already have appended another request.
		if (key !== indexKey || !extendsIndex(value, stored))
			throw new Error('Failed to retain self-funding recovery data');
	}
}

// Two storage handles can point at the same ledger. Never write a scan
// cursor through the second handle, even if the ledger index is missing.
export function hasFundingJournal(
	storage: IWalletDataStorage,
	requestId: string
): boolean {
	return (
		storage.loadWalletData(indexKey) !== null ||
		storage.loadWalletData(requestKey(requestId)) !== null
	);
}

export function loadAttempt(
	storage: IWalletDataStorage,
	requestId: string
): IFundingAttempt {
	const raw = storage.loadWalletData(requestKey(requestId));
	if (!raw) throw new Error('No local self-funding attempt');
	const attempt = JSON.parse(raw) as IFundingAttempt;
	const { txid, state, terms, hex } = attempt;
	if (
		terms.requestId !== requestId ||
		terms.point !== txid + ':0' ||
		typeof txid !== 'string' ||
		!digest.test(txid) ||
		!steps.includes(state) ||
		(state === 'reserved' || state === 'signing' ? hex !== undefined : !hex)
	)
		throw new Error('Inconsistent self-funding record');
	return attempt;
}

/** Recover request IDs even if the caller died without receiving a reply.
 * Never expose the signed bytes or encrypted backup in the summary. */
export function listLndRegtestFundingAttempts(
	storage: IWalletDataStorage
): { requestId: string; txid: string; lastStep: IFundingAttempt['state'] }[] {
	return requestIds(storage.loadWalletData(indexKey)).map((requestId) => {
		const { txid, state, terms } = loadAttempt(storage, requestId);
		if (storage.loadWalletData(coinKey(terms.payerPoint)) !== requestId)
			throw new Error('Missing self-funding coin reservation');
		return { requestId, txid, lastStep: state };
	});
}

export function assertUnused(
	storage: IWalletDataStorage,
	terms: ISelfFundingTerms
): void {
	if (
		storage.loadWalletData(requestKey(terms.requestId)) !== null ||
		storage.loadWalletData(coinKey(terms.payerPoint)) !== null
	)
		throw new Error(
			'Self-funding already attempted. Reconcile the original transaction'
		);
}

/** Reserve the request, discoverable index, payer coin and recovery evidence
 * in one replacement. Every later step must match the last saved record. */
export function reserveFunding(
	storage: IWalletDataStorage,
	initial: Omit<IFundingAttempt, 'state' | 'hex'> & {
		recovery: IRecoveryRecord;
	}
): (step: IFundingAttempt['state'], signedHex?: string) => void {
	const { requestId, payerPoint } = initial.terms;
	const key = requestKey(requestId);
	const coin = coinKey(payerPoint);
	const reservation = { key: coin, value: requestId };
	let previous = JSON.stringify({ ...initial, state: 'reserved' });
	for (let conflicts = 0; ; conflicts++) {
		assertUnused(storage, initial.terms);
		const raw = storage.loadWalletData(indexKey);
		const ids = requestIds(raw);
		// Check every previously indexed coin before extending this snapshot.
		listLndRegtestFundingAttempts(storage);
		if (ids.includes(requestId)) {
			assertUnused(storage, initial.terms);
			throw new Error('Missing indexed self-funding record');
		}
		try {
			commit(storage, [
				{
					key: indexKey,
					expected: raw,
					value: JSON.stringify([...ids, requestId])
				},
				{ key, expected: null, value: previous },
				{ ...reservation, expected: null }
			]);
			break;
		} catch (error) {
			// Only rebase a rejected comparison on a strictly longer index.
			// A failed flush or readback could already have committed.
			if (
				!(error instanceof WalletDataConflict) ||
				conflicts >= 3 ||
				!extendsIndex(raw ?? '[]', storage.loadWalletData(indexKey))
			)
				throw error;
		}
	}
	let next = 1;
	let hex: string | undefined;
	return (state, signedHex): void => {
		if (
			state !== steps[next] ||
			(state === 'signed' ? !signedHex : signedHex !== undefined)
		)
			throw new Error('Unexpected self-funding transition');
		if (signedHex) hex = signedHex;
		const value = JSON.stringify({ ...initial, state, hex });
		commit(storage, [
			{ key, expected: previous, value },
			{ ...reservation, expected: requestId }
		]);
		previous = value;
		next++;
	};
}

function checkpointKey(requestId: string): string {
	return requestKey(requestId) + ':checkpoint';
}

function validateCheckpoint(
	attempt: IFundingAttempt,
	saved: ILndRegtestRecoveryStatus
): void {
	const { recovery, terms, txid } = attempt;
	if (
		!saved ||
		!Array.isArray(saved.spends) ||
		!Number.isSafeInteger(saved.confirmations) ||
		saved.confirmations < 0 ||
		typeof saved.tip !== 'string'
	) {
		throw new Error('Invalid self-funding checkpoint');
	}
	const canceled =
		saved.state === 'canceled-unconfirmed' &&
		saved.height === saved.expiryHeight &&
		saved.confirmations === 0 &&
		saved.spends.length === 0;
	const confirmed =
		saved.state === 'open' &&
		recovery &&
		Number.isSafeInteger(recovery.requiredConfs) &&
		recovery.requiredConfs > 0 &&
		saved.confirmations >= recovery.requiredConfs &&
		saved.confirmations <= saved.height &&
		saved.spends.length === 0;
	const spent =
		(saved.state === 'conflicting-input' || saved.state === 'funding-spent') &&
		saved.confirmations === 0 &&
		saved.spends.length > 0 &&
		saved.spends.every(
			(s) =>
				s &&
				digest.test(s.txid) &&
				Number.isSafeInteger(s.confirmations) &&
				s.confirmations >= 0 &&
				(saved.state === 'funding-spent'
					? s.target === 'funding'
					: s.target === 'payer' || s.target === 'provider')
		);
	if (
		!recovery ||
		!attempt.hex ||
		saved.requestId !== terms.requestId ||
		saved.txid !== txid ||
		saved.expiryHeight !== recovery.expiryHeight ||
		!digest.test(saved.tip) ||
		!Number.isSafeInteger(saved.height) ||
		saved.height < 1 ||
		!(canceled || confirmed || spent)
	)
		throw new Error('Invalid self-funding checkpoint');
}

export function loadLndRegtestCheckpoint(
	storage: IWalletDataStorage,
	requestId: string
): ILndRegtestRecoveryStatus | null {
	const raw = storage.loadWalletData(checkpointKey(requestId));
	if (raw === null) return null;
	const saved = JSON.parse(raw) as ILndRegtestRecoveryStatus;
	validateCheckpoint(loadAttempt(storage, requestId), saved);
	return saved;
}

/** Only invoked after a fresh local chain and LND review. Never replace
 * the first observation, even if a later branch has greater depth. */
export function retainCheckpoint(
	storage: IWalletDataStorage,
	status: ILndRegtestRecoveryStatus
): void {
	const attempt = loadAttempt(storage, status.requestId);
	validateCheckpoint(attempt, status);
	commit(storage, [
		{
			key: checkpointKey(status.requestId),
			expected: null,
			value: JSON.stringify(status)
		}
	]);
}
