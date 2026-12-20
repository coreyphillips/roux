/** Owner-side backup checks for incoming v1 anchor openings on regtest. */
import { verify } from '@bitcoinerlab/secp256k1';
import { keys, script as channelScript } from 'beignet/lightning';
import { payments, script, Transaction } from 'bitcoinjs-lib';
import { IHttpEndpoint, requestJson } from '../link/http';
import {
	IKey,
	IOpeningSnapshot,
	IOpeningTerms,
	localKey,
	pubkey,
	unsigned
} from './lnd-opening';

/** Extracted locally from LND's single-channel backup with chanbackup.Single.
 * Never accept decoded data, a backup or a reader from the opener. */
export interface ILndBackupFields {
	point: string;
	provider: string;
	capacitySat: number;
	fundingIndex: number;
	delayIndex: number;
	delay: number;
	providerFundingKey: string;
	revocationBase: string;
	commitmentHex: string;
	signature: string;
}

export type LndBackupReader = (
	backup: string,
	publicKey: string
) => Promise<ILndBackupFields>;

export interface IRecoveryRecord {
	backup: string;
	receiverCommitmentPoint: string;
	expiryHeight: number;
	requiredConfs: number;
}

function check(value: unknown, message: string): asserts value {
	if (!value) throw new Error(message);
}

// Local regtest policy. Require a full day of nominal block time in
// addition to the negotiated depth. This cannot guarantee inclusion.
const warningBlocks = 144;

export function fundingWindow(
	row: IOpeningSnapshot['pending']['pending_open_channels'][number],
	height: number
): Pick<IRecoveryRecord, 'expiryHeight' | 'requiredConfs'> {
	const {
		funding_expiry_blocks: remaining,
		confirmations_until_active: depth
	} = row;
	check(
		Number.isSafeInteger(height) &&
			height > 0 &&
			typeof remaining === 'number' &&
			Number.isSafeInteger(remaining) &&
			remaining <= 2016 &&
			typeof depth === 'number' &&
			Number.isSafeInteger(depth) &&
			depth > 0 &&
			row.confirmation_height === 0 &&
			remaining > depth + warningBlocks,
		'Missing or insufficient LND funding window'
	);
	return { expiryHeight: height + remaining, requiredConfs: depth };
}

export async function localInfo(
	ep: IHttpEndpoint,
	terms: IOpeningTerms,
	tip: string
): Promise<number> {
	const info = await requestJson<IOpeningSnapshot['info']>(
		ep,
		'GET',
		'/v1/getinfo'
	);
	const height = info.block_height;
	check(
		info.synced_to_chain === true &&
			info.identity_pubkey === terms.recipient &&
			info.chains.length === 1 &&
			info.chains[0].chain === 'bitcoin' &&
			info.chains[0].network === 'regtest' &&
			info.block_hash === tip &&
			typeof height === 'number' &&
			Number.isSafeInteger(height) &&
			height > 0,
		'Unexpected LND identity, chain or tip'
	);
	return height;
}

export async function pendingWindow(
	ep: IHttpEndpoint,
	terms: IOpeningTerms,
	tip: string
): Promise<Pick<IRecoveryRecord, 'expiryHeight' | 'requiredConfs'>> {
	const height = await localInfo(ep, terms, tip);
	const { pending_open_channels } = await requestJson<
		IOpeningSnapshot['pending']
	>(ep, 'GET', '/v1/channels/pending');
	const matches = pending_open_channels.filter(
		(r) => r.channel.channel_point === terms.point
	);
	check(
		matches.length === 1 &&
			matches[0].channel.remote_node_pub === terms.provider &&
			matches[0].channel.initiator === 'INITIATOR_REMOTE' &&
			matches[0].channel.local_balance === String(terms.localBalanceSat),
		'Missing pending opening'
	);
	return fundingWindow(matches[0], height);
}

async function derive(
	ep: IHttpEndpoint,
	family: number,
	index: number
): Promise<Buffer> {
	check(
		Number.isInteger(index) && index >= 0 && index < 0x80000000,
		'Invalid backup key locator'
	);
	const key = await requestJson<IKey>(ep, 'POST', '/v2/wallet/key', {
		key_family: family,
		key_index: index
	});
	return localKey(key, family, index);
}

interface IVerifiedClose {
	close: Transaction;
	channel: ReturnType<typeof channelScript.createFundingScript>;
	peerSignature: Buffer;
	fundingKey: Buffer;
	providerKey: Buffer;
	delayBase: Buffer;
	perCommitment: Buffer;
	delayedKey: Buffer;
	delayedScript: Buffer;
	payoutIndex: number;
	fields: ILndBackupFields;
}

/** Rebuild the receiver's own delayed output. The earlier opening check
 * verifies the other commitment, which pays the receiver directly. */
export function verifyCloseData(
	terms: IOpeningTerms,
	funding: Transaction,
	point: string,
	fields: ILndBackupFields,
	fundingKey: Buffer,
	delayBase: Buffer
): IVerifiedClose {
	check(
		fields.point === terms.point &&
			fields.point === funding.getId() + ':0' &&
			fields.provider === terms.provider &&
			fields.capacitySat === terms.capacitySat &&
			funding.outs.length === 1 &&
			funding.outs[0].value === terms.capacitySat,
		'Backup belongs to a different opening'
	);
	const providerKey = pubkey(fields.providerFundingKey);
	const channel = channelScript.createFundingScript(fundingKey, providerKey);
	check(
		channel.p2wshOutput.equals(funding.outs[0].script),
		'Wrong backup funding script'
	);
	const close = unsigned(fields.commitmentHex);
	check(
		close.ins.length === 1 &&
			close.ins[0].hash.equals(funding.getHash()) &&
			close.ins[0].index === 0 &&
			close.outs.length === 4,
		'Unexpected local commitment'
	);
	const digest = close.hashForWitnessV0(
		0,
		channel.witnessScript,
		terms.capacitySat,
		Transaction.SIGHASH_ALL
	);
	check(
		/^(?:[0-9a-f]{2}){8,72}$/.test(fields.signature),
		'Invalid backup signature encoding'
	);
	const peerSignature = Buffer.concat([
		Buffer.from(fields.signature, 'hex'),
		Buffer.from([Transaction.SIGHASH_ALL])
	]);
	check(
		verify(
			digest,
			providerKey,
			script.signature.decode(peerSignature).signature,
			true
		),
		'Invalid provider signature on local commitment'
	);

	const perCommitment = pubkey(point);
	check(
		Number.isInteger(fields.delay) && fields.delay > 0 && fields.delay <= 144,
		'Unsupported recovery delay'
	);
	const delayedKey = keys.derivePublicKey(delayBase, perCommitment);
	const delayedScript = channelScript.buildToLocalScript(
		keys.deriveRevocationPubkey(pubkey(fields.revocationBase), perCommitment),
		delayedKey,
		fields.delay
	);
	const output = payments.p2wsh({ redeem: { output: delayedScript } }).output!;
	const matching = close.outs.filter((out) => out.script.equals(output));
	check(
		matching.length === 1 && matching[0].value === terms.localBalanceSat,
		'Wrong delayed payout in LND backup'
	);
	return {
		close,
		channel,
		peerSignature,
		fundingKey,
		providerKey,
		delayBase,
		perCommitment,
		delayedKey,
		delayedScript,
		payoutIndex: close.outs.indexOf(matching[0]),
		fields
	};
}

export async function checkRecoveryBackup(
	ep: IHttpEndpoint,
	terms: IOpeningTerms,
	funding: Transaction,
	record: IRecoveryRecord,
	read: LndBackupReader
): Promise<ReturnType<typeof verifyCloseData>> {
	check(
		typeof record.backup === 'string' &&
			record.backup.length > 0 &&
			record.backup.length < 32768 &&
			Buffer.from(record.backup, 'base64').toString('base64') === record.backup,
		'Invalid encrypted LND backup'
	);
	const key = await derive(ep, 7, 0);
	const fields = await read(record.backup, key.toString('base64'));
	return verifyCloseData(
		terms,
		funding,
		record.receiverCommitmentPoint,
		fields,
		await derive(ep, 0, fields.fundingIndex),
		await derive(ep, 4, fields.delayIndex)
	);
}

export async function captureRecovery(
	ep: IHttpEndpoint,
	terms: IOpeningTerms,
	tip: string,
	funding: Transaction,
	receiverCommitmentPoint: string,
	read: LndBackupReader
): Promise<IRecoveryRecord> {
	const window = await pendingWindow(ep, terms, tip);
	const { chan_backup: backup } = await requestJson<{ chan_backup: string }>(
		ep,
		'GET',
		'/v1/channels/backup/' + funding.getId() + '/0'
	);
	const record = { backup, receiverCommitmentPoint, ...window };
	await checkRecoveryBackup(ep, terms, funding, record, read);
	return record;
}

interface IClosedChannel {
	channel_point: string;
	remote_pubkey: string;
	capacity: string;
	close_type: string;
	chan_id: string;
	settled_balance: string;
}

export type FundingRecoveryState =
	| 'waiting'
	| 'expiry-near'
	| 'open'
	| 'canceled-unconfirmed'
	| 'confirmed-after-cancellation'
	| 'conflicting-input'
	| 'funding-spent'
	| 'reorged'
	| 'unresolved';

/** A cancellation alone cannot prove the Bitcoin transaction failed.
 * Conversely, confirmation alone says nothing about LND's channel state. */
export function recoveryState(
	terms: IOpeningTerms,
	window: Pick<IRecoveryRecord, 'expiryHeight' | 'requiredConfs'>,
	height: number,
	status: {
		output: 'mempool' | 'unknown' | 'confirmed';
		confirmations: number;
	},
	pending: IOpeningSnapshot['pending'],
	open: IOpeningSnapshot['open'],
	closed: IClosedChannel[]
): FundingRecoveryState {
	const waiting = pending.pending_open_channels.filter(
		(r) => r.channel.channel_point === terms.point
	);
	const channels = open.channels.filter((r) => r.channel_point === terms.point);
	const canceled = closed.filter((r) => r.channel_point === terms.point);
	const { expiryHeight, requiredConfs } = window;
	if (
		waiting.length + channels.length + canceled.length !== 1 ||
		!Number.isSafeInteger(height) ||
		height <= 0 ||
		!Number.isSafeInteger(status.confirmations) ||
		status.confirmations < 0 ||
		status.confirmations > height ||
		(status.output === 'mempool' && status.confirmations !== 0) ||
		(status.output === 'confirmed' && status.confirmations === 0) ||
		!Number.isSafeInteger(expiryHeight) ||
		expiryHeight <= 0 ||
		!Number.isSafeInteger(requiredConfs) ||
		requiredConfs <= 0 ||
		status.output === 'unknown'
	)
		return 'unresolved';
	if (channels.length) {
		const row = channels[0];
		return row.initiator === false &&
			row.remote_pubkey === terms.provider &&
			row.capacity === String(terms.capacitySat) &&
			status.output === 'confirmed' &&
			status.confirmations >= requiredConfs
			? 'open'
			: 'unresolved';
	}
	if (waiting.length) {
		const row = waiting[0];
		// Core and LND can be at the same tip while LND still processes
		// the funding notification. Do not infer progress from the tip alone.
		const first = status.confirmations ? height - status.confirmations + 1 : 0;
		if (
			row.channel.remote_node_pub !== terms.provider ||
			row.channel.initiator !== 'INITIATOR_REMOTE' ||
			row.channel.capacity !== String(terms.capacitySat) ||
			row.channel.local_balance !== String(terms.localBalanceSat) ||
			row.funding_expiry_blocks !== expiryHeight - height ||
			row.confirmation_height !== first ||
			row.confirmations_until_active !== requiredConfs - status.confirmations ||
			status.confirmations >= requiredConfs ||
			height >= expiryHeight
		)
			return 'unresolved';
		return expiryHeight - height <= warningBlocks + requiredConfs
			? 'expiry-near'
			: 'waiting';
	}
	const row = canceled[0];
	if (
		row.close_type !== 'FUNDING_CANCELED' ||
		row.chan_id !== '0' ||
		row.remote_pubkey !== terms.provider ||
		row.capacity !== String(terms.capacitySat) ||
		row.settled_balance !== String(terms.localBalanceSat) ||
		height < expiryHeight
	)
		return 'unresolved';
	if (status.output === 'mempool') return 'canceled-unconfirmed';
	const firstHeight = height - status.confirmations + 1;
	return status.confirmations >= Math.max(6, requiredConfs) &&
		firstHeight > expiryHeight
		? 'confirmed-after-cancellation'
		: 'unresolved';
}

export async function readRecoveryState(
	ep: IHttpEndpoint,
	terms: IOpeningTerms,
	record: IRecoveryRecord,
	tip: string,
	status: Parameters<typeof recoveryState>[3]
): Promise<{ state: FundingRecoveryState; height: number }> {
	const height = await localInfo(ep, terms, tip);
	const pending = await requestJson<IOpeningSnapshot['pending']>(
		ep,
		'GET',
		'/v1/channels/pending'
	);
	const open = await requestJson<IOpeningSnapshot['open']>(
		ep,
		'GET',
		'/v1/channels'
	);
	const closed = await requestJson<{ channels: IClosedChannel[] }>(
		ep,
		'GET',
		'/v1/channels/closed'
	);
	const state = recoveryState(
		terms,
		record,
		height,
		status,
		pending,
		open,
		closed.channels
	);
	return { state, height };
}
