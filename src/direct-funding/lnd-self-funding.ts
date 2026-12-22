/** A local Bitcoin Core payer funding its owner's stock LND on regtest. */
import { isPointCompressed, verify } from '@bitcoinerlab/secp256k1';
import {
	address,
	networks,
	payments,
	script,
	Transaction
} from 'bitcoinjs-lib';
import {
	findFundingSpends,
	fundingPoints,
	fundingSpenders,
	ILndFundingSpend,
	ILndFundingCheckpoint,
	stillOnChain
} from './lnd-chain';
import { ILndRegtestScanPending, resumeOutpointScan } from './lnd-rescan';
import {
	captureRecovery,
	FundingRecoveryState,
	readRecoveryState,
	LndBackupReader,
	pendingWindow
} from './lnd-recovery';
import {
	assertUnused,
	hasFundingJournal,
	IFundingAttempt,
	loadAttempt,
	loadLndRegtestCheckpoint,
	reserveFunding,
	retainCheckpoint
} from './lnd-journal';
import { IWalletDataStorage, isEphemeralStorage } from '../storage';
import type { BitcoinCoreChain } from '../swaps/bitcoin-core-chain';
import {
	IOpeningEvidence,
	IOpeningKeySearch,
	IOpeningTerms,
	observeLndOpening,
	openingEndpoint
} from './lnd-opening';

type Core = Pick<BitcoinCoreChain, 'rpc'>;

export interface ISelfFundingTerms extends IOpeningTerms {
	/** Local, single-use review ID. 32 random bytes in lowercase hex. */
	requestId: string;
	/** The exact coin selected in the owner's Core wallet. */
	payerPoint: string;
	maxMinerFeeSat: number;
	expiresAtMs: number;
}

/** Public confirmation details. Keep node access, witnesses and backup bytes local. */
export interface ILndRegtestFundingReview {
	requestId: string;
	point: string;
	payerPoint: string;
	recipient: string;
	provider: string;
	capacitySat: number;
	localBalanceSat: number;
	reserveSat: number;
	walletCostSat: number;
	feeSat: number;
	requiredConfs: number;
	expiryHeight: number;
	expiresAtMs: number;
}

export interface ILndRegtestFunding {
	/** Optional local decision after verification, before the first reservation.
	 * Without this callback the caller has already authorized the terms. */
	approve?: (review: Readonly<ILndRegtestFundingReview>) => Promise<boolean>;
	/** Trusted local connections. Core must select the payer wallet. */
	core: Core;
	lnd: Parameters<typeof observeLndOpening>[0];
	/** Locally reviewed and independent of the opening peer. */
	terms: ISelfFundingTerms;
	keys: IOpeningKeySearch;
	/** Trusted local decoder using stock LND's chanbackup package. */
	readBackup: LndBackupReader;
	/** The following three fields come from the opening peer. */
	receiverCommitmentPoint: string;
	evidence: IOpeningEvidence;
	providerSignedHex: string;
}

interface ICoin {
	scriptHex: string;
	sats: number;
}

function check(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(reason);
}

function point(input: Transaction['ins'][number]): string {
	return Buffer.from(input.hash).reverse().toString('hex') + ':' + input.index;
}

function checkExpiry(terms: ISelfFundingTerms): void {
	check(
		Number.isSafeInteger(terms.expiresAtMs) && terms.expiresAtMs > Date.now(),
		'Self-funding review has expired'
	);
}

function decode(hex: string): Transaction {
	check(
		typeof hex === 'string' &&
			hex.length <= 2000 &&
			/^(?:[0-9a-f]{2})+$/.test(hex),
		'Invalid funding transaction encoding'
	);
	const tx = Transaction.fromHex(hex);
	check(tx.toHex() === hex, 'Noncanonical funding transaction');
	return tx;
}

async function regtestTip(core: Core): Promise<string> {
	const info = await core.rpc<{
		chain: string;
		bestblockhash: string;
		initialblockdownload: boolean;
	}>('getblockchaininfo');
	const tip = info.bestblockhash;
	check(
		info.chain === 'regtest' &&
			info.initialblockdownload === false &&
			/^[a-f0-9]{64}$/.test(tip),
		'Requires synced Bitcoin Core on regtest'
	);
	return tip;
}

async function readCoin(
	core: Core,
	input: Transaction['ins'][number],
	tip: string,
	ours: boolean
): Promise<ICoin> {
	const id = Buffer.from(input.hash).reverse().toString('hex');
	const output = await core.rpc<{
		bestblock: string;
		confirmations: number;
		coinbase: boolean;
		value: number;
		scriptPubKey: { hex: string };
	} | null>('gettxout', [id, input.index, true]);
	check(
		output &&
			output.bestblock === tip &&
			output.coinbase === false &&
			Number.isSafeInteger(output.confirmations) &&
			output.confirmations >= 1,
		'Missing, spent, unconfirmed or stale funding coin'
	);
	const scriptHex = output.scriptPubKey.hex;
	check(/^0014[0-9a-f]{40}$/.test(scriptHex), 'Expected a P2WPKH funding coin');
	const sats = Math.round(output.value * 1e8);
	check(
		Number.isSafeInteger(sats) && sats > 0 && sats / 1e8 === output.value,
		'Invalid funding coin value'
	);
	const addr = address.fromOutputScript(
		Buffer.from(scriptHex, 'hex'),
		networks.regtest
	);
	const owner = await core.rpc<{ ismine: boolean; scriptPubKey: string }>(
		'getaddressinfo',
		[addr]
	);
	check(
		owner.ismine === ours && owner.scriptPubKey === scriptHex,
		'Unexpected funding coin ownership'
	);
	return { scriptHex, sats };
}

/** Only a native P2WPKH witness committing to both inputs and every output. */
function checkWitness(tx: Transaction, index: number, coin: ICoin): void {
	const witness = tx.ins[index].witness;
	const [encoded, pubkey] = witness;
	check(
		witness.length === 2 &&
			isPointCompressed(pubkey) &&
			payments.p2wpkh({ pubkey }).output!.toString('hex') === coin.scriptHex,
		'Witness does not match funding coin'
	);
	const { signature, hashType } = script.signature.decode(encoded);
	check(hashType === Transaction.SIGHASH_ALL, 'Funding requires SIGHASH_ALL');
	const digest = tx.hashForWitnessV0(
		index,
		payments.p2pkh({ pubkey }).output!,
		coin.sats,
		hashType
	);
	check(
		verify(digest, pubkey, signature, true),
		'Invalid funding input signature'
	);
}

/** Inspect the peer's signed contribution against the payer's own view of
 * the UTXO set. Input zero belongs to the payer. No change or service fee. */
export async function checkContributions(
	core: Core,
	terms: ISelfFundingTerms,
	unsignedHex: string,
	providerSignedHex: string
): Promise<{ tip: string; payer: ICoin; feeSat: number }> {
	checkExpiry(terms);
	const tx = decode(providerSignedHex);
	check(
		tx.version === 2 &&
			tx.locktime === 0 &&
			tx.ins.length === 2 &&
			tx.ins.every((i) => !i.script.length && i.sequence === 0xffffffff) &&
			tx.outs.length === 1 &&
			tx.outs[0].value === terms.capacitySat &&
			terms.point === tx.getId() + ':0',
		'Unexpected self-funding transaction'
	);
	check(
		point(tx.ins[0]) === terms.payerPoint &&
			point(tx.ins[1]) !== terms.payerPoint &&
			tx.ins[0].witness.length === 0,
		'Expected one unsigned payer coin at input zero'
	);
	const bare = tx.clone();
	bare.setWitness(1, []);
	check(
		bare.toHex() === unsignedHex,
		'Provider changed the opening transaction'
	);
	const tip = await regtestTip(core);
	const payer = await readCoin(core, tx.ins[0], tip, true);
	const provider = await readCoin(core, tx.ins[1], tip, false);
	check(
		provider.sats === terms.capacitySat - terms.localBalanceSat,
		'Provider contribution differs from reviewed terms'
	);
	const feeSat = payer.sats - terms.localBalanceSat;
	check(
		Number.isSafeInteger(terms.maxMinerFeeSat) &&
			Number.isSafeInteger(feeSat) &&
			feeSat > 0 &&
			feeSat <= terms.maxMinerFeeSat,
		'Miner fee outside approved range'
	);
	checkWitness(tx, 1, provider);
	return { tip, payer, feeSat };
}

export interface ILndRegtestRecoveryStatus extends ILndFundingCheckpoint {
	state: FundingRecoveryState;
	expiryHeight: number;
	confirmations: number;
	spends: ILndFundingSpend[];
}

/** Compare with a previously saved local observation. Preserve the original
 * checkpoint across polls. A status never authorizes a signature or retry. */
export async function getLndRegtestRecoveryStatus(
	core: Core,
	lnd: ILndRegtestFunding['lnd'],
	storage: IWalletDataStorage,
	requestId: string,
	checkpoint?: ILndRegtestRecoveryStatus
): Promise<ILndRegtestRecoveryStatus> {
	const result = await reviewRecovery(
		core,
		lnd,
		storage,
		requestId,
		checkpoint
	);
	if (result.state === 'scanning') throw new Error('Unexpected scan progress');
	return result;
}

/** Explicitly persist one batch in a separate local scan store. Supply the
 * same original observation on every call. No partial spend list is returned. */
export async function resumeLndRegtestRecoveryScan(
	core: Core,
	lnd: ILndRegtestFunding['lnd'],
	storage: IWalletDataStorage,
	requestId: string,
	progress: IWalletDataStorage,
	checkpoint?: ILndRegtestRecoveryStatus
): Promise<ILndRegtestRecoveryStatus | ILndRegtestScanPending> {
	if (
		!progress ||
		progress === storage ||
		hasFundingJournal(progress, requestId)
	)
		throw new Error('Separate rescan storage required');
	return reviewRecovery(core, lnd, storage, requestId, checkpoint, progress);
}

async function reviewRecovery(
	core: Core,
	lnd: ILndRegtestFunding['lnd'],
	storage: IWalletDataStorage,
	requestId: string,
	checkpoint?: ILndRegtestRecoveryStatus,
	progress?: IWalletDataStorage
): Promise<ILndRegtestRecoveryStatus | ILndRegtestScanPending> {
	const attempt = loadAttempt(storage, requestId);
	const { terms, recovery, txid } = attempt;
	check(recovery, 'No saved LND recovery record');
	const pinned = loadLndRegtestCheckpoint(storage, requestId);
	if (
		pinned &&
		checkpoint &&
		(pinned.tip !== checkpoint.tip ||
			pinned.height !== checkpoint.height ||
			pinned.requestId !== checkpoint.requestId ||
			pinned.txid !== checkpoint.txid ||
			pinned.state !== checkpoint.state)
	)
		throw new Error('Checkpoint differs from retained observation');
	const prior = pinned ?? (checkpoint && { ...checkpoint });
	const tip = await regtestTip(core);
	const status = await readFundingOutput(core, attempt, tip);
	const view = await readRecoveryState(
		openingEndpoint(lnd),
		terms,
		recovery,
		tip,
		status
	);
	const { height } = view;
	const displaced =
		prior && !(await stillOnChain(core, prior, requestId, txid, height))
			? { height: prior.height, hash: prior.tip, spends: prior.spends }
			: undefined;
	let spends: ILndFundingSpend[] = [];
	if (progress) {
		check(
			displaced &&
				status.output === 'unknown' &&
				attempt.hex &&
				attempt.state !== 'reserved',
			'Rescan requires a displaced observation and missing funding output'
		);
		const funding = decode(attempt.hex);
		const scan = await resumeOutpointScan(
			core,
			progress,
			requestId,
			fundingPoints(funding),
			displaced,
			{ height, hash: tip }
		);
		if (!Array.isArray(scan)) return scan;
		spends = fundingSpenders(funding, scan);
	} else if (
		status.output === 'unknown' &&
		attempt.hex &&
		attempt.state !== 'reserved'
	) {
		spends = await findFundingSpends(
			core,
			decode(attempt.hex),
			height,
			tip,
			displaced
		);
	}
	let state = view.state;
	if (spends.length) {
		const spent = spends.some((s) => s.target === 'funding');
		const conflict = spends.some((s) => s.target !== 'funding');
		state =
			spent && conflict
				? 'unresolved'
				: spent
				? 'funding-spent'
				: 'conflicting-input';
	}
	if (displaced) {
		state = 'reorged';
	} else if (
		state === 'confirmed-after-cancellation' &&
		(!pinned ||
			prior?.state !== 'canceled-unconfirmed' ||
			prior.confirmations !== 0 ||
			prior.expiryHeight !== recovery.expiryHeight ||
			prior.height !== recovery.expiryHeight)
	) {
		// A closed-channel row cannot establish when cancellation was observed.
		state = 'unresolved';
	}
	check(
		(await core.rpc('getbestblockhash')) === tip,
		'Chain tip changed during recovery review'
	);
	return {
		state,
		height,
		requestId,
		txid,
		spends,
		tip,
		expiryHeight: recovery.expiryHeight,
		confirmations: status.confirmations
	};
}

/** Record the first eligible local observation. This is an explicit write.
 * Neither this call nor a status lookup can authorize a spend. */
export async function captureLndRegtestCheckpoint(
	core: Core,
	lnd: ILndRegtestFunding['lnd'],
	storage: IWalletDataStorage,
	requestId: string
): Promise<ILndRegtestRecoveryStatus> {
	if (loadLndRegtestCheckpoint(storage, requestId))
		throw new Error('Self-funding checkpoint already retained');
	const current = await getLndRegtestRecoveryStatus(
		core,
		lnd,
		storage,
		requestId
	);
	retainCheckpoint(storage, current);
	return current;
}

interface IFundingStatus {
	txid: string;
	lastStep: IFundingAttempt['state'];
	output: 'unknown' | 'mempool' | 'confirmed';
	confirmations: number;
}

/** Read-only reconciliation. An absent output may be spent, conflicted or
 * unknown. Never infer that it is safe to pay again. */
export async function getLndRegtestFundingStatus(
	core: Core,
	storage: IWalletDataStorage,
	requestId: string
): Promise<IFundingStatus> {
	const attempt = loadAttempt(storage, requestId);
	return readFundingOutput(core, attempt);
}

async function readFundingOutput(
	core: Core,
	attempt: IFundingAttempt,
	reviewedTip?: string
): Promise<IFundingStatus> {
	const { txid, state, hex } = attempt;
	const unknown = {
		txid,
		lastStep: state,
		output: 'unknown' as const,
		confirmations: 0
	};
	if (state === 'reserved' || state === 'signing') return unknown;
	check(hex, 'Missing signed transaction');
	const tx = decode(hex);
	check(
		tx.getId() === txid &&
			tx.outs.length === 1 &&
			tx.ins.length === 2 &&
			point(tx.ins[0]) === attempt.terms.payerPoint &&
			point(tx.ins[1]) !== attempt.terms.payerPoint,
		'Inconsistent signed transaction'
	);
	const tip = reviewedTip ?? (await regtestTip(core));
	const output = await core.rpc<{
		bestblock: string;
		confirmations: number;
		value: number;
		scriptPubKey: { hex: string };
	} | null>('gettxout', [txid, 0, true]);
	if (!output) return unknown;
	check(
		output.bestblock === tip &&
			Number.isSafeInteger(output.confirmations) &&
			output.confirmations >= 0 &&
			output.value === tx.outs[0].value / 1e8 &&
			output.scriptPubKey.hex === tx.outs[0].script.toString('hex'),
		'Inconsistent funding output'
	);
	return {
		txid,
		lastStep: state,
		output: output.confirmations ? 'confirmed' : 'mempool',
		confirmations: output.confirmations
	};
}

async function checkCoinLock(core: Core, payerPoint: string): Promise<void> {
	const locks =
		await core.rpc<{ txid: string; vout: number }[]>('listlockunspent');
	check(
		locks.some(({ txid, vout }) => txid + ':' + vout === payerPoint),
		'Payer coin lock missing. Reconcile the original transaction'
	);
}

/** Regtest only. Share one durable ledger per payer wallet. The caller authorizes one exact opening.
 * Core signs last and publishes locally. No witness goes back to the peer.
 * An interrupted attempt requires reconciliation, never a second signature. */
export async function fundLndRegtestChannel(
	options: ILndRegtestFunding,
	storage: IWalletDataStorage
): Promise<string> {
	const {
		core,
		providerSignedHex,
		receiverCommitmentPoint,
		readBackup,
		approve
	} = options;
	const terms = { ...options.terms };
	const evidence = { ...options.evidence };
	const lnd = { ...options.lnd };
	const keys = { start: { ...options.keys.start }, count: options.keys.count };
	check(!isEphemeralStorage(storage), 'Self-funding needs durable storage');
	check(
		typeof storage.commitWalletData === 'function',
		'Self-funding needs durable atomic storage'
	);
	assertUnused(storage, terms);
	const contributions = (): ReturnType<typeof checkContributions> =>
		checkContributions(core, terms, evidence.fundingHex, providerSignedHex);
	const { tip, payer, feeSat } = await contributions();
	const observation = await observeLndOpening(lnd, terms, evidence, keys, tip);
	check(observation.state === 'pending', 'Expected a pending opening');
	const ep = openingEndpoint(lnd);
	const recovery = await captureRecovery(
		ep,
		terms,
		tip,
		decode(evidence.fundingHex),
		receiverCommitmentPoint,
		readBackup
	);
	const recheckWindow = async (): Promise<void> => {
		const current = await pendingWindow(ep, terms, tip);
		check(
			current.expiryHeight === recovery.expiryHeight &&
				current.requiredConfs === recovery.requiredConfs,
			'LND funding window changed'
		);
	};
	if (approve) {
		checkExpiry(terms);
		const accepted = await approve(
			Object.freeze({
				requestId: terms.requestId,
				point: terms.point,
				payerPoint: terms.payerPoint,
				recipient: terms.recipient,
				provider: terms.provider,
				capacitySat: terms.capacitySat,
				localBalanceSat: observation.localBalanceSat,
				reserveSat: observation.reserveSat,
				walletCostSat: payer.sats,
				feeSat,
				requiredConfs: recovery.requiredConfs,
				expiryHeight: recovery.expiryHeight,
				expiresAtMs: terms.expiresAtMs
			})
		);
		check(accepted === true, 'Opening was not approved');
		checkExpiry(terms);
		await recheckWindow();
		const current = await observeLndOpening(lnd, terms, evidence, keys, tip);
		check(
			current.state === 'pending' &&
				current.reserveSat === observation.reserveSat &&
				current.localBalanceSat === observation.localBalanceSat,
			'Opening changed during approval'
		);
		// A mempool spend during review need not change the chain tip.
		const reviewed = await contributions();
		check(
			reviewed.tip === tip && reviewed.feeSat === feeSat,
			'Funding changed during approval'
		);
	}
	check(
		(await core.rpc('getbestblockhash')) === tip,
		'Chain tip changed during review'
	);
	checkExpiry(terms);

	const txid = terms.point.split(':')[0];
	const record = reserveFunding(storage, { txid, feeSat, terms, recovery });
	const [payerId, vout] = terms.payerPoint.split(':');
	const coins = [{ txid: payerId, vout: Number(vout) }];
	// A persistent lock alone also succeeds on an already locked coin.
	// Claim exclusively first, then persist without unlocking in between.
	check(
		(await core.rpc('lockunspent', [false, coins, false])) === true,
		'Could not claim the selected coin'
	);
	check(
		(await core.rpc('lockunspent', [false, coins, true])) === true,
		'Could not persist the selected coin lock'
	);
	// The inputs can still change while Core acquires the lock.
	const current = await contributions();
	check(current.tip === tip, 'Chain tip changed before signing');
	record('signing');
	await recheckWindow();
	await checkCoinLock(core, terms.payerPoint);
	check(
		(await core.rpc('getbestblockhash')) === tip,
		'Chain tip changed before signing'
	);
	checkExpiry(terms);
	const result = await core.rpc<{ complete: boolean; hex: string }>(
		'signrawtransactionwithwallet',
		[providerSignedHex]
	);
	check(
		result.complete === true,
		'Wallet did not complete the funding transaction'
	);
	const signedHex = result.hex;
	const signed = decode(signedHex);
	check(signed.getId() === txid, 'Wallet changed the funding transaction');
	checkWitness(signed, 0, payer);
	signed.setWitness(0, []);
	check(
		signed.toHex() === providerSignedHex,
		'Wallet changed the provider witness'
	);
	record('signed', signedHex);

	const [test] = await core.rpc<{ txid: string; allowed: boolean }[]>(
		'testmempoolaccept',
		[[signedHex]]
	);
	check(
		test?.allowed === true && test.txid === txid,
		'Core rejected the funding transaction'
	);
	record('publishing');
	await recheckWindow();
	await checkCoinLock(core, terms.payerPoint);
	check(
		(await core.rpc('getbestblockhash')) === tip,
		'Chain tip changed before publication'
	);
	checkExpiry(terms);
	check(
		(await core.rpc('sendrawtransaction', [signedHex])) === txid,
		'Unknown publication outcome. Reconcile the original transaction'
	);
	record('submitted');
	return txid;
}
