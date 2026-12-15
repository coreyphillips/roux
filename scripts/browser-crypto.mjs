// Only the two Node operations used by the shared Roux client.
import { sha256 } from '@noble/hashes/sha256';
import { Buffer } from 'buffer';

export default {
	randomBytes(size) {
		return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size)));
	},
	createHash(algorithm) {
		if (algorithm !== 'sha256') throw new Error('Expected SHA-256');
		const hash = sha256.create();
		return {
			update(bytes) {
				hash.update(bytes);
				return this;
			},
			digest(encoding) {
				const result = Buffer.from(hash.digest());
				return encoding ? result.toString(encoding) : result;
			}
		};
	}
};
