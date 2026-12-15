import { gcm } from '@noble/ciphers/aes';
import { chacha20, chacha20poly1305 } from '@noble/ciphers/chacha';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { crypto } from 'beignet/lightning';

// Beignet verifies the complete provider against its own known-answer vectors.
crypto.setCryptoProvider({
	sha256,
	hmacSha256: (key, data) => hmac(sha256, key, data),
	hkdfSha256: (ikm, salt, info, length) =>
		hkdf(sha256, ikm, salt, info, length),
	aes256GcmEncrypt: (key, iv, data, aad) => gcm(key, iv, aad).encrypt(data),
	aes256GcmDecrypt: (key, iv, data, aad) => gcm(key, iv, aad).decrypt(data),
	chacha20Poly1305Encrypt: (key, nonce, data, aad) =>
		chacha20poly1305(key, nonce, aad).encrypt(data),
	chacha20Poly1305Decrypt: (key, nonce, data, aad) =>
		chacha20poly1305(key, nonce, aad).decrypt(data),
	chacha20: (key, nonce, data) => chacha20(key, nonce, data),
	randomBytes: (size) =>
		Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(size)))
});
