/** Receiver-side observation of a new regtest v1 anchor channel. */
import { isPointCompressed, verify } from '@bitcoinerlab/secp256k1';
import { script } from 'beignet/lightning';
import { Transaction } from 'bitcoinjs-lib';
import { IHttpEndpoint, requestJson } from '../link/http';

/** Agreed independently of the evidence sent by the opening peer. */
export interface IOpeningTerms {
	recipient: string;
	provider: string;
	/** Display txid and output index, separated by a colon. */
	point: string;
	capacitySat: number;
	localBalanceSat: number;
	maxReserveSat: number;
}

/** Provider's unsigned funding transaction, unsigned local commitment and
 * the recipient's compact funding_signed signature on that commitment. */
export interface IOpeningEvidence {
	fundingHex: string;
	commitmentHex: string;
	providerFundingKey: string;
	fundingSignedHex: string;
}

/** The receiver supplies these locators locally. They need not be equal. */
export interface IOpeningKeyIndices {
	funding: number;
	payment: number;
}

export interface IOpeningKeySearch {
	/** Search each family independently, starting at these local hints. */
	start: IOpeningKeyIndices;
	/** Maximum number of derivations per family, from 1 to 64. */
	count: number;
}

interface IChannelRow {
	channel_point: string;
	commitment_type: string;
	capacity: string;
	local_balance: string;
	local_chan_reserve_sat: string;
	chan_status_flags: string;
}
interface IPending extends IChannelRow {
	initiator: string;
	remote_node_pub: string;
}
interface IActive extends IChannelRow {
	active: boolean;
	initiator: boolean;
	remote_pubkey: string;
	zero_conf: boolean;
	push_amount_sat: string;
}
export interface IKey {
	raw_key_bytes: string;
	key_loc: { key_family: number; key_index: number };
}

/** Only public data from the recipient's own LND. */
export interface IOpeningSnapshot {
	info: {
		identity_pubkey: string;
		chains: { chain: string; network: string }[];
		synced_to_chain: boolean;
		block_hash?: string;
		block_height?: number;
	};
	pending: {
		pending_open_channels: {
			channel: IPending;
			funding_expiry_blocks?: number;
			confirmations_until_active?: number;
			confirmation_height?: number;
		}[];
	};
	open: { channels: IActive[] };
	fundingKey: IKey;
	paymentKey: IKey;
}

/** A point-in-time match. This carries no authority to sign or publish. */
export interface IOpeningObservation {
	state: 'pending' | 'active';
	point: string;
	localBalanceSat: number;
	reserveSat: number;
}

function check(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

export function pubkey(hex: string): Buffer {
	check(
		typeof hex === 'string' && /^0[23][a-f0-9]{64}$/.test(hex),
		'Invalid public key'
	);
	const key = Buffer.from(hex, 'hex');
	check(isPointCompressed(key), 'Invalid public key');
	return key;
}

export function localKey(key: IKey, family: number, index: number): Buffer {
	check(
		key.key_loc.key_family === family && key.key_loc.key_index === index,
		'Unexpected key locator'
	);
	const raw = Buffer.from(key.raw_key_bytes, 'base64');
	check(raw.toString('base64') === key.raw_key_bytes, 'Invalid key encoding');
	return pubkey(raw.toString('hex'));
}

export function unsigned(hex: string): Transaction {
	check(
		typeof hex === 'string' &&
			hex.length <= 20000 &&
			/^(?:[0-9a-f]{2})+$/.test(hex),
		'Invalid transaction encoding'
	);
	const tx = Transaction.fromHex(hex);
	check(
		tx.version === 2 &&
			tx.toHex() === hex &&
			!tx.hasWitnesses() &&
			tx.ins.every((input) => input.script.length === 0),
		'Expected unsigned v2 transaction'
	);
	return tx;
}

function checkCommitment(
	terms: IOpeningTerms,
	evidence: IOpeningEvidence,
	fundingKey: Buffer,
	paymentKey: Buffer
): void {
	const providerKey = pubkey(evidence.providerFundingKey);
	check(!providerKey.equals(fundingKey), 'Funding keys must differ');
	const fundingScript = script.createFundingScript(fundingKey, providerKey);
	const funding = unsigned(evidence.fundingHex);
	const commitment = unsigned(evidence.commitmentHex);
	// Restrict this experiment to the exact two-input, no-change case.
	check(
		funding.ins.length === 2 &&
			funding.outs.length === 1 &&
			terms.point === funding.getId() + ':0',
		'Unexpected funding transaction'
	);
	check(
		funding.outs[0].value === terms.capacitySat &&
			funding.outs[0].script.equals(fundingScript.p2wshOutput),
		'Wrong funding output'
	);
	check(
		commitment.ins.length === 1 &&
			commitment.ins[0].index === 0 &&
			commitment.ins[0].hash.equals(funding.getHash()),
		'Commitment spends another output'
	);
	check(
		typeof evidence.fundingSignedHex === 'string' &&
			/^[0-9a-f]{128}$/.test(evidence.fundingSignedHex),
		'Invalid signature encoding'
	);
	const hash = commitment.hashForWitnessV0(
		0,
		fundingScript.witnessScript,
		terms.capacitySat,
		Transaction.SIGHASH_ALL
	);
	check(
		verify(
			hash,
			fundingKey,
			Buffer.from(evidence.fundingSignedHex, 'hex'),
			true
		),
		'Invalid receiver commitment signature'
	);
	const payout = script.buildToRemoteAnchorOutput(paymentKey).script;
	const matches = commitment.outs.filter((out) => out.script.equals(payout));
	check(
		matches.length === 1 && matches[0].value === terms.localBalanceSat,
		'Wrong recipient payout'
	);
}

function checkIndices(indices: IOpeningKeyIndices): void {
	for (const index of [indices.funding, indices.payment]) {
		check(
			Number.isInteger(index) && index >= 0 && index <= 0x7fffffff,
			'Invalid key index'
		);
	}
}

/** Validate a local snapshot. The caller must control the source of the
 * snapshot and the approved terms. Neither may come from the provider. */
export function inspectOpening(
	terms: IOpeningTerms,
	evidence: IOpeningEvidence,
	indices: IOpeningKeyIndices,
	snapshot: IOpeningSnapshot
): IOpeningObservation {
	checkIndices(indices);
	pubkey(terms.recipient);
	pubkey(terms.provider);
	const { info, pending, open } = snapshot;
	check(
		info.chains.length === 1 &&
			info.chains[0].chain === 'bitcoin' &&
			info.chains[0].network === 'regtest' &&
			info.synced_to_chain === true,
		'Requires a synced Bitcoin regtest node'
	);
	check(
		info.identity_pubkey === terms.recipient &&
			terms.provider !== terms.recipient,
		'Unexpected receiver'
	);
	check(
		[terms.capacitySat, terms.localBalanceSat, terms.maxReserveSat].every(
			Number.isSafeInteger
		) &&
			terms.capacitySat < 2 ** 24 &&
			terms.localBalanceSat > 0 &&
			terms.localBalanceSat < terms.capacitySat &&
			terms.maxReserveSat >= 0 &&
			terms.maxReserveSat < terms.localBalanceSat,
		'Invalid opening terms'
	);

	const waiting = pending.pending_open_channels.filter(
		(entry) => entry.channel.channel_point === terms.point
	);
	const opened = open.channels.filter(
		(channel) => channel.channel_point === terms.point
	);
	check(
		waiting.length + opened.length === 1,
		'Missing or ambiguous channel point'
	);
	const channel = waiting.length ? waiting[0].channel : opened[0];
	if (waiting.length) {
		const row = waiting[0].channel;
		check(
			row.initiator === 'INITIATOR_REMOTE' &&
				row.remote_node_pub === terms.provider &&
				row.chan_status_flags === '',
			'Unexpected pending channel'
		);
	} else {
		const row = opened[0];
		check(
			row.active === true &&
				row.zero_conf === false &&
				row.initiator === false &&
				row.remote_pubkey === terms.provider &&
				row.chan_status_flags === 'ChanStatusDefault' &&
				row.push_amount_sat === String(terms.localBalanceSat),
			'Unexpected active channel'
		);
	}
	check(
		channel.commitment_type === 'ANCHORS' &&
			channel.capacity === String(terms.capacitySat) &&
			channel.local_balance === String(terms.localBalanceSat),
		'Channel terms differ'
	);
	const reserveSat = Number(channel.local_chan_reserve_sat);
	check(
		Number.isSafeInteger(reserveSat) &&
			reserveSat >= 0 &&
			reserveSat <= terms.maxReserveSat &&
			String(reserveSat) === channel.local_chan_reserve_sat,
		'Invalid or excessive channel reserve'
	);
	checkCommitment(
		terms,
		evidence,
		localKey(snapshot.fundingKey, 0, indices.funding),
		localKey(snapshot.paymentKey, 3, indices.payment)
	);
	return {
		state: waiting.length ? 'pending' : 'active',
		point: terms.point,
		localBalanceSat: terms.localBalanceSat,
		reserveSat
	};
}

/** The provider never chooses the range. Match the two scripts separately
 * because the receiving wallet can advance each key family independently.
 * A match only selects candidates for the full checks in inspectOpening. */
export async function locateOpeningKeys(
	evidence: IOpeningEvidence,
	search: IOpeningKeySearch,
	derive: (family: number, index: number) => Promise<IKey>
): Promise<IOpeningKeyIndices> {
	const { funding, payment } = search.start;
	const { count } = search;
	checkIndices({ funding, payment });
	check(
		Number.isInteger(count) &&
			count > 0 &&
			count <= 64 &&
			Math.max(funding, payment) + count <= 0x80000000,
		'Invalid local key search range'
	);
	const provider = pubkey(evidence.providerFundingKey);
	const tx = unsigned(evidence.fundingHex);
	const commitment = unsigned(evidence.commitmentHex);
	check(tx.outs.length === 1, 'Expected one channel output');
	async function find(
		family: number,
		start: number,
		match: (key: Buffer) => boolean
	): Promise<number> {
		for (let index = start; index < start + count; index++) {
			const key = localKey(await derive(family, index), family, index);
			if (match(key)) return index;
		}
		throw new Error('No matching local key in family ' + family);
	}
	return {
		funding: await find(0, funding, (key) =>
			script
				.createFundingScript(key, provider)
				.p2wshOutput.equals(tx.outs[0].script)
		),
		payment: await find(3, payment, (key) => {
			const payout = script.buildToRemoteAnchorOutput(key).script;
			return commitment.outs.some((out) => out.script.equals(payout));
		})
	};
}

export function openingEndpoint(
	options: Parameters<typeof observeLndOpening>[0]
): IHttpEndpoint {
	return {
		host: options.host,
		port: options.port ?? 8080,
		ca: options.ca,
		headers: { 'Grpc-Metadata-macaroon': options.macaroonHex }
	};
}

/** Read the recipient's own TLS-authenticated LND. Uses WalletKit DeriveKey,
 * never DeriveNextKey. Throws on missing evidence, including an opening that
 * changes phase between requests. Rereading the observation is harmless. */
export async function observeLndOpening(
	options: {
		host: string;
		port?: number;
		ca: Buffer | string;
		macaroonHex: string;
	},
	terms: IOpeningTerms,
	evidence: IOpeningEvidence,
	indices: IOpeningKeyIndices | IOpeningKeySearch,
	expectedBlockHash?: string
): Promise<IOpeningObservation> {
	const expected = { ...terms };
	const proof = { ...evidence };
	const ep = openingEndpoint(options);
	const derive = (family: number, index: number): Promise<IKey> =>
		requestJson(ep, 'POST', '/v2/wallet/key', {
			key_family: family,
			key_index: index
		});
	const keys =
		'start' in indices
			? await locateOpeningKeys(proof, indices, derive)
			: { ...indices };
	checkIndices(keys);
	const info = await requestJson<IOpeningSnapshot['info']>(
		ep,
		'GET',
		'/v1/getinfo'
	);
	if (expectedBlockHash !== undefined) {
		check(
			info.block_hash === expectedBlockHash,
			'LND and Bitcoin Core disagree on the chain tip'
		);
	}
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
	return inspectOpening(expected, proof, keys, {
		info,
		pending,
		open,
		fundingKey: await derive(0, keys.funding),
		paymentKey: await derive(3, keys.payment)
	});
}
