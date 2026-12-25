// @ts-nocheck -- vendored verbatim; this repo's noUncheckedIndexedAccess would need logic edits. Golden-tested instead.
// Vendored from @arcium-hq/client 0.20.0-rc.4 (GPL-3.0-only, https://github.com/arcium-hq/arcium-tooling).
// Imports adjusted for @noble v2 and this flat folder; logic unchanged. See ./README.md.
import {
    RescueDesc,
    toVec,
    FpField,
    CURVE25519_BASE_FIELD,
} from './rescueDesc';
import { deserializeLE, serializeLE } from './cryptography';
import { Matrix } from './matrix';
import { getBinSize } from './utils';
import {
    ctLt,
    ctAdd,
    ctSelect,
    ctSub,
    ctSignBit,
    verifyBinSize,
} from './ctUtils';
import { RescuePrimeHash } from './rescuePrimeHash';

/**
 * Block size m for Rescue cipher operations.
 * Rescue operates on 5-element blocks of field elements.
 */
const RESCUE_CIPHER_BLOCK_SIZE = 5;

/**
 * The Rescue cipher in Counter (CTR) mode, with a fixed block size m = 5.
 * See: https://tosc.iacr.org/index.php/ToSC/article/view/8695/8287
 */
export class RescueCipherCommon {
    desc: RescueDesc;

    /**
     * Construct a RescueCipherCommon instance using a shared secret.
     * The key is derived using RescuePrimeHash and used to initialize the RescueDesc.
     * @param sharedSecret - Shared secret to derive the cipher key from.
     */
    constructor(sharedSecret: Uint8Array, field: FpField) {
        if (sharedSecret.length != 32) {
            throw Error(`sharedSecret must be of length 32 (found ${sharedSecret.length})`);
        }

        const hasher = new RescuePrimeHash(field);

        // In case `field` is different from CURVE25519_BASE_FIELD we need to injectively map sharedSecret
        // to a vector of elements over `field`.
        const converted = [];
        if (field === CURVE25519_BASE_FIELD) {
            // Reduced into the field: an ML-KEM shared secret is any 32 bytes, where an X25519 one
            // is already an element of it.
            converted.push(field.create(deserializeLE(sharedSecret)));
        }
        else {
            // We chunk sharedSecret by field.BYTES - 1 and convert.
            const chunkSize = field.BYTES - 1;
            const nChunks = Math.ceil(sharedSecret.length / chunkSize);
            for (let i = 0; i < nChunks; ++i) {
                converted.push(deserializeLE(sharedSecret.slice(i * chunkSize, (i + 1) * chunkSize)));
            }
        }

        // We follow [Section 4, Option 1.](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-56Cr2.pdf).
        // For our choice of hash function, we have:
        // - H_outputBits = hasher.digestLength = RESCUE_CIPHER_BLOCK_SIZE
        // - max_H_inputBits = arbitrarily long, as the Rescue-Prime hash function is built upon the
        //   sponge construction
        // - L = RESCUE_CIPHER_BLOCK_SIZE.

        // Build the vector `counter || Z || FixedInfo` (we only have i = 1, since reps = 1).
        // For the FixedInfo we simply take L.
        const counter = [1n, ...converted, BigInt(RESCUE_CIPHER_BLOCK_SIZE)];
        const rescueKey = hasher.digest(counter);
        this.desc = new RescueDesc(
            field,
            { kind: 'cipher', key: rescueKey },
        );
    }

    /**
     * Encrypt the plaintext vector in Counter (CTR) mode (raw, returns bigints).
     * @param plaintext - Array of plaintext bigints to encrypt.
     * @param nonce - 16-byte nonce for CTR mode.
     * @returns Ciphertext as an array of bigints.
     * @throws Error if the nonce is not 16 bytes long.
     */
    encrypt_raw(plaintext: bigint[], nonce: Uint8Array): bigint[] {
        if (nonce.length !== 16) {
            throw Error(`nonce must be of length 16 (found ${nonce.length})`);
        }
        const binSize = getBinSize(this.desc.field.ORDER - 1n);

        function encryptBatch(desc: RescueDesc, ptxt: bigint[], cntr: bigint[]): bigint[] {
            if (cntr.length !== RESCUE_CIPHER_BLOCK_SIZE) {
                throw Error(`counter must be of length ${RESCUE_CIPHER_BLOCK_SIZE} (found ${cntr.length})`);
            }
            const encryptedCounter = desc.permute(new Matrix(desc.field, toVec(cntr)));
            const ciphertext = [];
            for (let i = 0; i < ptxt.length; ++i) {
                if (!verifyBinSize(ptxt[i], binSize - 1n) || ctSignBit(ptxt[i], binSize) || !ctLt(ptxt[i], desc.field.ORDER, binSize)) {
                    throw Error(`plaintext must be non-negative and less than ${desc.field.ORDER}`);
                }
                const sum = ctAdd(ptxt[i], encryptedCounter.data[i][0], binSize);
                ciphertext.push(ctSelect(ctLt(sum, desc.field.ORDER, binSize), sum, ctSub(sum, desc.field.ORDER, binSize), binSize));
            }
            return ciphertext;
        }

        const nBlocks = Math.ceil(plaintext.length / RESCUE_CIPHER_BLOCK_SIZE);
        const counter = getCounter(deserializeLE(nonce), nBlocks);

        const ciphertext = [];
        for (let i = 0; i < nBlocks; ++i) {
            const cnt = RESCUE_CIPHER_BLOCK_SIZE * i;
            const newCiphertext = encryptBatch(
                this.desc,
                plaintext.slice(cnt, Math.min(cnt + RESCUE_CIPHER_BLOCK_SIZE, plaintext.length)),
                counter.slice(cnt, cnt + RESCUE_CIPHER_BLOCK_SIZE),
            );
            for (let j = 0; j < newCiphertext.length; ++j) {
                ciphertext.push(newCiphertext[j]);
            }
        }
        return ciphertext;
    }

    /**
     * Encrypt the plaintext vector in Counter (CTR) mode and serialize each block.
     * @param plaintext - Array of plaintext bigints to encrypt.
     * @param nonce - 16-byte nonce for CTR mode.
     * @returns Ciphertext as an array of arrays of numbers (each 32 bytes).
     */
    encrypt(plaintext: bigint[], nonce: Uint8Array): number[][] {
        return this.encrypt_raw(plaintext, nonce).map((c) => Array.from(serializeLE(c, 32)));
    }

    /**
     * Decrypt the ciphertext vector in Counter (CTR) mode (raw, expects bigints).
     * @param ciphertext - Array of ciphertext bigints to decrypt.
     * @param nonce - 16-byte nonce for CTR mode.
     * @returns Decrypted plaintext as an array of bigints.
     * @throws Error if the nonce is not 16 bytes long.
     */
    decrypt_raw(ciphertext: bigint[], nonce: Uint8Array): bigint[] {
        if (nonce.length !== 16) {
            throw Error(`nonce must be of length 16 (found ${nonce.length})`);
        }
        const binSize = getBinSize(this.desc.field.ORDER - 1n);

        function decryptBatch(desc: RescueDesc, ctxt: bigint[], cntr: bigint[]): bigint[] {
            if (cntr.length !== RESCUE_CIPHER_BLOCK_SIZE) {
                throw Error(`counter must be of length ${RESCUE_CIPHER_BLOCK_SIZE} (found ${cntr.length})`);
            }
            const encryptedCounter = desc.permute(new Matrix(desc.field, toVec(cntr)));
            const decrypted = [];
            for (let i = 0; i < ctxt.length; ++i) {
                const diff = ctSub(ctxt[i], encryptedCounter.data[i][0], binSize);
                decrypted.push(ctSelect(ctSignBit(diff, binSize), ctAdd(diff, desc.field.ORDER, binSize), diff, binSize));
            }
            return decrypted;
        }

        const nBlocks = Math.ceil(ciphertext.length / RESCUE_CIPHER_BLOCK_SIZE);
        const counter = getCounter(deserializeLE(nonce), nBlocks);

        const decrypted = [];
        for (let i = 0; i < nBlocks; ++i) {
            const cnt = RESCUE_CIPHER_BLOCK_SIZE * i;
            const newDecrypted = decryptBatch(
                this.desc,
                ciphertext.slice(cnt, Math.min(cnt + RESCUE_CIPHER_BLOCK_SIZE, ciphertext.length)),
                counter.slice(cnt, cnt + RESCUE_CIPHER_BLOCK_SIZE),
            );
            for (let j = 0; j < newDecrypted.length; ++j) {
                decrypted.push(newDecrypted[j]);
            }
        }
        return decrypted;
    }

    /**
     * Deserialize and decrypt the ciphertext vector in Counter (CTR) mode.
     * @param ciphertext - Array of arrays of numbers (each 32 bytes) to decrypt.
     * @param nonce - 16-byte nonce for CTR mode.
     * @returns Decrypted plaintext as an array of bigints.
     */
    decrypt(ciphertext: number[][], nonce: Uint8Array): bigint[] {
        return this.decrypt_raw(ciphertext.map((c) => {
            if (c.length !== 32) {
                throw Error(`ciphertext must be of length 32 (found ${c.length})`);
            }
            return deserializeLE(Uint8Array.from(c));
        }), nonce);
    }
}

/**
 * Generate the counter values for Rescue cipher CTR mode.
 * @param nonce - Initial nonce as a bigint.
 * @param nBlocks - Number of blocks to generate counters for.
 * @returns Array of counter values as bigints.
 */
function getCounter(nonce: bigint, nBlocks: number): bigint[] {
    const counter = [];
    for (let i = 0n; i < nBlocks; ++i) {
        counter.push(nonce);
        counter.push(i);
        // Pad to RESCUE_CIPHER_BLOCK_SIZE elements per counter block
        for (let j = 2; j < RESCUE_CIPHER_BLOCK_SIZE; ++j) {
            counter.push(0n);
        }
    }
    return counter;
}
