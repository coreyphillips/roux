/**
 * A wallet can derive swap secrets from a private seed and a public per-swap
 * reference. Before payment, funding or signing, compare the recovered bytes
 * with the public terms saved at creation.
 */
import crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { crypto as bcrypto } from 'beignet/lightning';
import {
	IReverseSwapRecord,
	ISubmarineSwapRecord,
	ISwapRecordSecrets,
	ISwapSecretProvider,
	SwapError
} from './types';

const SWAP_SECRET_ID_BYTES = 16;
const FILE_SECRET_SALT = Buffer.from('roux-swap-secrets-v1');

function validProviderId(id: unknown): id is string {
	return typeof id === 'string' && id.length > 0 && id.trim() === id;
}

export function isSwapSecretRef(value: unknown): value is ISwapRecordSecrets {
	const ref = value as Partial<ISwapRecordSecrets> | null;
	return (
		validProviderId(ref?.provider) &&
		typeof ref.idHex === 'string' &&
		/^[0-9a-f]{32}$/.test(ref.idHex)
	);
}

export function newSwapSecretRef(
	provider: ISwapSecretProvider
): ISwapRecordSecrets {
	if (!validProviderId(provider.id))
		throw new SwapError(
			'a swap secret provider needs a nonempty id',
			'secrets'
		);
	return {
		provider: provider.id,
		idHex: crypto.randomBytes(SWAP_SECRET_ID_BYTES).toString('hex')
	};
}

function seedFileError(file: string, error: unknown): SwapError {
	if (error instanceof SwapError) return error;
	const code = (error as NodeJS.ErrnoException).code;
	return new SwapError(
		`cannot access swap seed file "${file}" (${code ?? 'I/O error'})`,
		'secrets'
	);
}

function publishSeed(filePath: string, dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = path.join(
		dir,
		`.roux-seed-${crypto.randomBytes(16).toString('hex')}.tmp`
	);
	const fd = fs.openSync(temp, 'wx', 0o600);
	try {
		try {
			fs.writeFileSync(fd, crypto.randomBytes(32).toString('hex'));
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// A hard link publishes a complete seed atomically and cannot replace
		// a seed already published by a concurrent initializer.
		try {
			fs.linkSync(temp, filePath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
		}
	} finally {
		fs.unlinkSync(temp);
	}
}

/** A competing initializer can see the file before the publisher has synced its directories. */
function syncSeedDirectories(dir: string): void {
	if (process.platform === 'win32') return;
	let current = fs.realpathSync(dir);
	const device = fs.statSync(current).dev;
	for (;;) {
		const fd = fs.openSync(current, 'r');
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		const parent = path.dirname(current);
		if (parent === current || fs.statSync(parent).dev !== device) return;
		// A concurrent initializer under this account could only have created
		// entries in writable directories. Older ancestors need no open or sync.
		try {
			fs.accessSync(parent, fs.constants.W_OK);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return;
			throw err;
		}
		current = parent;
	}
}

/** A 32-byte seed encoded as hex. Keep a backup alongside the swap ledger. */
export class FileSecretProvider implements ISwapSecretProvider {
	readonly id: string;

	/** Open an existing seed. Derivation never provisions a missing seed. */
	constructor(
		private readonly filePath: string,
		opts: { id?: string } = {}
	) {
		this.id = opts.id ?? 'file';
		if (!validProviderId(this.id))
			throw new SwapError(
				'a swap secret provider needs a nonempty id',
				'secrets'
			);
	}

	/** Provision a seed on first setup. Existing files are validated and never replaced. */
	static create(
		filePath: string,
		opts: { id?: string } = {}
	): FileSecretProvider {
		const provider = new FileSecretProvider(filePath, opts);
		try {
			const dir = path.dirname(path.resolve(filePath));
			try {
				provider.readSeed(true);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
				publishSeed(filePath, dir);
				provider.readSeed(true);
			}
			syncSeedDirectories(dir);
			return provider;
		} catch (err) {
			throw seedFileError(filePath, err);
		}
	}

	derivePreimage(idHex: string): Buffer {
		return this.expand(idHex, 'preimage', 0);
	}

	deriveClaimKey(idHex: string): Buffer {
		return this.scalar(idHex, 'claim');
	}

	deriveRefundKey(idHex: string): Buffer {
		return this.scalar(idHex, 'refund');
	}

	private scalar(idHex: string, role: string): Buffer {
		for (let counter = 0; counter < 256; counter++) {
			const candidate = this.expand(idHex, role, counter);
			if (bcrypto.isValidPrivateKey(candidate)) return candidate;
		}
		throw new SwapError(
			`${role} key derivation exhausted its counter`,
			'secrets'
		);
	}

	private expand(idHex: string, role: string, counter: number): Buffer {
		if (typeof idHex !== 'string' || !/^[0-9a-f]{32}$/.test(idHex))
			throw new SwapError(
				'a swap secret id must be 16 bytes of lowercase hex',
				'secrets'
			);
		const info = Buffer.concat([
			Buffer.from(idHex, 'hex'),
			Buffer.from(role),
			Buffer.from([counter])
		]);
		try {
			return Buffer.from(
				crypto.hkdfSync('sha256', this.readSeed(), FILE_SECRET_SALT, info, 32)
			);
		} catch (err) {
			throw seedFileError(this.filePath, err);
		}
	}

	private readSeed(sync = false): Buffer {
		const flags =
			fs.constants.O_RDONLY |
			(fs.constants.O_NOFOLLOW ?? 0) |
			(fs.constants.O_NONBLOCK ?? 0);
		const fd = fs.openSync(this.filePath, flags);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile())
				throw new SwapError(
					`the seed file "${this.filePath}" must be a regular file`,
					'secrets'
				);
			// POSIX mode bits are meaningful here. The host manages Windows ACLs.
			if (process.platform !== 'win32' && stat.mode & 0o077)
				throw new SwapError(
					`the seed file "${this.filePath}" must grant access only to its owner (chmod 600)`,
					'secrets'
				);
			const hex =
				stat.size <= 66
					? fs.readFileSync(fd, 'utf8').replace(/\r?\n$/, '')
					: '';
			if (!/^[0-9a-f]{64}$/i.test(hex))
				throw new SwapError(
					`the seed file "${this.filePath}" must contain exactly 32 bytes of hex`,
					'secrets'
				);
			if (sync && process.platform !== 'win32') fs.fsyncSync(fd);
			return Buffer.from(hex, 'hex');
		} finally {
			fs.closeSync(fd);
		}
	}
}

/** Return a per-record recovery error if its provider is missing or its reference is malformed. */
export function swapSecretsProblem(
	record: { secrets?: ISwapRecordSecrets },
	provider?: ISwapSecretProvider
): string | null {
	const named = record.secrets;
	if (named === undefined) return null;
	if (!isSwapSecretRef(named)) return 'its swap secret reference is invalid';
	if (!provider)
		return `its secrets are derived by "${named.provider}", which this client was not given (pass swaps.secrets)`;
	if (provider.id !== named.provider)
		return `its secrets are derived by "${named.provider}", but swaps.secrets is "${provider.id}"`;
	return null;
}

type SecretRole = 'preimage' | 'claim' | 'refund';

export async function deriveSwapSecret(
	provider: ISwapSecretProvider,
	idHex: string,
	role: SecretRole
): Promise<Buffer> {
	const method = {
		preimage: 'derivePreimage',
		claim: 'deriveClaimKey',
		refund: 'deriveRefundKey'
	} as const;
	let bytes: Buffer;
	try {
		bytes = await provider[method[role]](idHex);
	} catch (err) {
		if (err instanceof SwapError && err.code === 'secrets') throw err;
		throw new SwapError(
			`"${provider.id}" could not derive the ${role} secret`,
			'secrets'
		);
	}
	if (
		!(bytes instanceof Uint8Array) ||
		bytes.length !== 32 ||
		(role !== 'preimage' && !bcrypto.isValidPrivateKey(bytes))
	)
		throw new SwapError(
			`"${provider.id}" derived an invalid ${role} secret`,
			'secrets'
		);
	return Buffer.from(bytes);
}

function legacySecret(hex: string | undefined, role: SecretRole): Buffer {
	if (typeof hex !== 'string' || !/^[0-9a-f]{64}$/i.test(hex))
		throw new SwapError(
			`the stored ${role} secret must be 32 bytes of hex`,
			'secrets'
		);
	const bytes = Buffer.from(hex, 'hex');
	if (role !== 'preimage' && !bcrypto.isValidPrivateKey(bytes))
		throw new SwapError(`the stored ${role} key is invalid`, 'secrets');
	return bytes;
}

function recordProvider(
	ref: ISwapRecordSecrets,
	provider?: ISwapSecretProvider
): ISwapSecretProvider {
	const problem = swapSecretsProblem({ secrets: ref }, provider);
	if (problem) throw new SwapError(problem, 'secrets');
	return provider!;
}

function checkPublicKey(
	key: Buffer,
	expectedHex: string,
	role: SecretRole
): void {
	if (bcrypto.getPublicKey(key).toString('hex') !== expectedHex)
		throw new SwapError(
			`the recovered ${role} key does not match this swap's public key`,
			'secrets'
		);
}

function checkedClaimSecrets(
	record: IReverseSwapRecord,
	privateKey: Buffer,
	preimage: Buffer
): { privateKey: Buffer; preimage: Buffer } {
	if (
		crypto.createHash('sha256').update(preimage).digest('hex') !==
		record.paymentHashHex
	)
		throw new SwapError(
			"the recovered preimage does not match this swap's payment hash",
			'secrets'
		);
	checkPublicKey(privateKey, record.claimPubkeyHex, 'claim');
	return { privateKey, preimage };
}

/** Verify legacy records before a synchronous payment handoff. */
export function inlineReverseSwapSecrets(record: IReverseSwapRecord): {
	privateKey: Buffer;
	preimage: Buffer;
} {
	return checkedClaimSecrets(
		record,
		legacySecret(record.claimPrivkeyHex, 'claim'),
		legacySecret(record.preimageHex, 'preimage')
	);
}

/** Recover and verify the claim key and preimage for a new or legacy record. */
export async function reverseSwapSecrets(
	record: IReverseSwapRecord,
	provider?: ISwapSecretProvider
): Promise<{ privateKey: Buffer; preimage: Buffer }> {
	if (record.secrets === undefined) return inlineReverseSwapSecrets(record);
	const source = recordProvider(record.secrets, provider);
	const privateKey = await deriveSwapSecret(
		source,
		record.secrets.idHex,
		'claim'
	);
	const preimage = await deriveSwapSecret(
		source,
		record.secrets.idHex,
		'preimage'
	);
	return checkedClaimSecrets(record, privateKey, preimage);
}

/** Recover and verify the refund key before funding or signing a refund. */
export async function submarineRefundKey(
	record: ISubmarineSwapRecord,
	provider?: ISwapSecretProvider
): Promise<Buffer> {
	const key =
		record.secrets === undefined
			? legacySecret(record.refundPrivkeyHex, 'refund')
			: await deriveSwapSecret(
					recordProvider(record.secrets, provider),
					record.secrets.idHex,
					'refund'
			  );
	checkPublicKey(key, record.refundPubkeyHex, 'refund');
	return key;
}
