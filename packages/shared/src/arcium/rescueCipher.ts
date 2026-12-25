// @ts-nocheck -- vendored verbatim; this repo's noUncheckedIndexedAccess would need logic edits. Golden-tested instead.
// Vendored from @arcium-hq/client 0.20.0-rc.4 (GPL-3.0-only, https://github.com/arcium-hq/arcium-tooling).
// Imports adjusted for @noble v2 and this flat folder; logic unchanged. See ./README.md.
import {
    CURVE25519_BASE_FIELD,
} from './rescueDesc';
import { RescueCipherCommon } from './rescueCipherCommon';

/**
 * The Rescue cipher over Curve25519's base field in Counter (CTR) mode, with a fixed block size m = 5.
 * See: https://tosc.iacr.org/index.php/ToSC/article/view/8695/8287
 */
export class RescueCipher {
    cipher: RescueCipherCommon;

    /**
     * Construct a RescueCipher instance using a shared secret.
     * The key is derived using RescuePrimeHash and used to initialize the RescueDesc.
     * @param sharedSecret - Shared secret to derive the cipher key from.
     */
    constructor(sharedSecret: Uint8Array) {
        this.cipher = new RescueCipherCommon(sharedSecret, CURVE25519_BASE_FIELD);
    }

    /**
     * Encrypt the plaintext vector in Counter (CTR) mode and serialize each block.
     * @param plaintext - Array of plaintext bigints to encrypt.
     * @param nonce - 16-byte nonce for CTR mode.
     * @returns Ciphertext as an array of arrays of numbers (each 32 bytes).
     */
    encrypt(plaintext: bigint[], nonce: Uint8Array): number[][] {
        return this.cipher.encrypt(plaintext, nonce);
    }

    /**
     * Deserialize and decrypt the ciphertext vector in Counter (CTR) mode.
     * @param ciphertext - Array of arrays of numbers (each 32 bytes) to decrypt.
     * @param nonce - 16-byte nonce for CTR mode.
     * @returns Decrypted plaintext as an array of bigints.
     */
    decrypt(ciphertext: number[][], nonce: Uint8Array): bigint[] {
        return this.cipher.decrypt(ciphertext, nonce);
    }
}
