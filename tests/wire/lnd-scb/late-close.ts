/** Disposable regtest only. No public signing API. An opening commitment
 * can be revoked once a channel operates. Require either a retained
 * cancellation before inclusion or intact local history of non-use. */
import assert from 'node:assert/strict';
import {
	address,
	crypto,
	networks,
	Psbt,
	script,
	Transaction
} from 'bitcoinjs-lib';
import { verify } from '@bitcoinerlab/secp256k1';
import {
	getLndRegtestRecoveryStatus,
	ILndRegtestFunding,
	ILndBackupFields
} from '../../../src/lnd';
import { openingEndpoint } from '../../../src/direct-funding/lnd-opening';
import { checkRecoveryBackup } from '../../../src/direct-funding/lnd-recovery';
import { FileStorage } from '../../../src/storage';
import { readBackup } from './reader';
import { inspectArchive } from './archived-opening';
import { loadAttempt } from '../../../src/direct-funding/lnd-journal';

type Status = Awaited<ReturnType<typeof getLndRegtestRecoveryStatus>>;
interface ITestWallet {
	destination: string;
	signPsbt(packet: string): Promise<string>;
}

async function signInput(
	wallet: ITestWallet,
	tx: Transaction,
	prevout: Transaction['outs'][number],
	witnessScript: Buffer,
	key: {
		family: 0 | 4;
		index: number;
		base: Buffer;
		tweak?: Buffer;
		expected: Buffer;
	}
): Promise<Buffer> {
	assert.equal(tx.ins.length, 1);
	const { hash, index, sequence } = tx.ins[0];
	const psbt = new Psbt({ network: networks.regtest });
	psbt.setVersion(tx.version);
	psbt.setLocktime(tx.locktime);
	psbt.addInput({
		hash,
		index,
		sequence,
		witnessUtxo: prevout,
		witnessScript,
		sighashType: Transaction.SIGHASH_ALL,
		bip32Derivation: [
			{
				masterFingerprint: Buffer.alloc(4),
				pubkey: key.base,
				path: "m/1017'/1'/" + key.family + "'/0/" + key.index
			}
		]
	});
	// WalletKit's PsbtKeyTypeInputSignatureTweakSingle applies the public
	// BOLT 3 per-commitment tweak to the delayed key inside LND.
	if (key.tweak)
		psbt.addUnknownKeyValToInput(0, {
			key: Buffer.from([0x51]),
			value: key.tweak
		});
	for (const out of tx.outs) psbt.addOutput(out);
	const packet = Psbt.fromBase64(await wallet.signPsbt(psbt.toBase64()), {
		network: networks.regtest
	});
	const sigs = packet.data.inputs[0].partialSig;
	assert(sigs && sigs.length === 1 && sigs[0].pubkey.equals(key.expected));
	const { signature, hashType } = script.signature.decode(sigs[0].signature);
	assert.equal(hashType, Transaction.SIGHASH_ALL);
	const digest = tx.hashForWitnessV0(0, witnessScript, prevout.value, hashType);
	assert(verify(digest, key.expected, signature, true));
	return sigs[0].signature;
}

export async function recoverTestOpening(
	wallet: ITestWallet,
	storage: FileStorage,
	session: Pick<ILndRegtestFunding, 'lnd' | 'core' | 'terms'>,
	canceled: Status
): Promise<{ closeHex: string; sweepHex: string; delay: number }> {
	const { core, lnd, terms } = session;
	const { requestId } = terms;
	assert.equal(process.env.ROUX_LND_DELAY_REGTEST, '1');
	assert.equal(canceled.state, 'canceled-unconfirmed');
	assert.equal(canceled.confirmations, 0);
	assert.equal(canceled.height, canceled.expiryHeight);
	const verifyLate = async (): Promise<void> => {
		const current = await getLndRegtestRecoveryStatus(
			core,
			lnd,
			storage,
			requestId,
			canceled
		);
		assert.notEqual(current.state, 'reorged', 'Changed cancellation block');
		assert.equal(current.state, 'confirmed-after-cancellation');
		assert.equal(current.expiryHeight, canceled.expiryHeight);
		assert(current.height - current.confirmations + 1 > canceled.height);
		assert.equal(
			await core.rpc('getblockhash', [canceled.height]),
			canceled.tip,
			'Changed cancellation block'
		);
	};

	return signExit(wallet, storage, session, verifyLate);
}

type Exit = ReturnType<typeof recoverTestOpening>;

// Called synchronously with a read-only file descriptor while the receiver
// is stopped. Only this closure can pair its archive with the later signer.
export function archivedExit(
	fd: number,
	storage: FileStorage,
	connections: Pick<ILndRegtestFunding, 'lnd' | 'core'>
): (wallet: ITestWallet) => Exit {
	const { session, verify: verifyHistory } = inspectArchive(
		fd,
		storage,
		connections
	);
	// Consume this review before the first await, including on failure.
	let used = false;
	return async (wallet): Exit => {
		assert(!used, 'Archive review already used');
		used = true;
		return signExit(wallet, storage, session, verifyHistory);
	};
}

async function signExit(
	wallet: ITestWallet,
	storage: FileStorage,
	{ lnd, terms }: Pick<ILndRegtestFunding, 'lnd' | 'terms'>,
	verifyLate: (fields?: ILndBackupFields) => Promise<void>
): Exit {
	await verifyLate();
	const saved = loadAttempt(storage, terms.requestId);
	assert(saved.hex && saved.recovery);
	assert.deepEqual(saved.terms, terms);
	const funding = Transaction.fromHex(saved.hex);
	const {
		close,
		channel,
		fields,
		fundingKey,
		providerKey,
		peerSignature,
		delayBase,
		delayedKey,
		delayedScript,
		perCommitment,
		payoutIndex
	} = await checkRecoveryBackup(
		openingEndpoint(lnd),
		terms,
		funding,
		saved.recovery,
		readBackup
	);
	assert.equal(fields.delay, 144);
	assert.equal(terms.localBalanceSat, 100000);
	const destination = address.toOutputScript(
		wallet.destination,
		networks.regtest
	);
	assert.equal(destination.toString('hex').slice(0, 4), '0014');
	const sweep = new Transaction();
	sweep.version = 2;
	sweep.addInput(close.getHash(), payoutIndex, fields.delay);
	sweep.addOutput(destination, terms.localBalanceSat - 500);

	// Prepare and verify the sweep before completing the commitment.
	await verifyLate(fields);
	const delayedSig = await signInput(
		wallet,
		sweep,
		close.outs[payoutIndex],
		delayedScript,
		{
			family: 4,
			index: fields.delayIndex,
			base: delayBase,
			expected: delayedKey,
			tweak: crypto.sha256(Buffer.concat([perCommitment, delayBase]))
		}
	);
	sweep.setWitness(0, [delayedSig, Buffer.alloc(0), delayedScript]);
	await verifyLate(fields);
	const localSig = await signInput(
		wallet,
		close,
		funding.outs[0],
		channel.witnessScript,
		{
			family: 0,
			index: fields.fundingIndex,
			base: fundingKey,
			expected: fundingKey
		}
	);
	const ordered =
		Buffer.compare(fundingKey, providerKey) < 0
			? [localSig, peerSignature]
			: [peerSignature, localSig];
	close.setWitness(0, [Buffer.alloc(0), ...ordered, channel.witnessScript]);
	await verifyLate(fields);
	return {
		closeHex: close.toHex(),
		sweepHex: sweep.toHex(),
		delay: fields.delay
	};
}
