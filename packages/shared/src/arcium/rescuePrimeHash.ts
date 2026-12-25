// @ts-nocheck -- vendored verbatim; this repo's noUncheckedIndexedAccess would need logic edits. Golden-tested instead.
// Vendored from @arcium-hq/client 0.20.0-rc.4 (GPL-3.0-only, https://github.com/arcium-hq/arcium-tooling).
// Imports adjusted for @noble v2 and this flat folder; logic unchanged. See ./README.md.
import {
    RescueDesc,
    FpField,
} from './rescueDesc';
import { Matrix } from './matrix';

/**
 * The Rescue-Prime hash function, as described in https://eprint.iacr.org/2020/1143.pdf, offering 256 bits
 * of security against collision, preimage and second-preimage attacks for any field of size at least 102 bits.
 * We use the sponge construction with fixed rate = 7 and capacity = 5 (i.e., m = 12), and truncate the
 * output to 5 field elements.
 */
export class RescuePrimeHash {
    desc: RescueDesc;

    rate: number;

    digestLength: number;

    /**
     * Construct a RescuePrimeHash instance with rate = 7 and capacity = 5.
     */
    constructor(field: FpField) {
        this.desc = new RescueDesc(
            field,
            { kind: 'hash', m: 12, capacity: 5 },
        );

        this.rate = 7;
        this.digestLength = 5;
    }

    // This is Algorithm 1 from https://eprint.iacr.org/2020/1143.pdf, though with the padding (see Algorithm 2).
    // The hash is truncated to digestLength elements.
    // According to Section 2.2, this offers min(log2(CURVE25519_BASE_FIELD.ORDER) / 2 * min(digestLength, capacity), s)
    // bits of security against collision, preimage and second-preimage attacks.
    // The security level is thus of the order of 256 bits for any field of size at least 102 bits.
    // The rate and capacity are chosen to achieve minimal number of rounds 8.
    /**
     * Compute the Rescue-Prime hash of a message, with padding as described in Algorithm 2 of the paper.
     * @param message - Input message as an array of bigints.
     * @returns Hash output as an array of bigints (length = digestLength).
     */
    digest(message: bigint[]): bigint[] {
        // Create a copy and pad message to avoid mutating input parameter
        const paddedMessage = [...message, 1n];
        while (paddedMessage.length % this.rate !== 0) {
            paddedMessage.push(0n);
        }
        const zeros = [];
        for (let i = 0; i < this.desc.m; ++i) {
            zeros.push([0n]);
        }
        let state = new Matrix(this.desc.field, zeros);
        for (let r = 0; r < paddedMessage.length / this.rate; ++r) {
            const data = [];
            for (let i = 0; i < this.rate; ++i) {
                data[i] = [paddedMessage[r * this.rate + i]];
            }
            for (let i = this.rate; i < this.desc.m; ++i) {
                data[i] = [0n];
            }
            const s = new Matrix(this.desc.field, data);
            state = this.desc.permute(state.add(s, true));
        }
        const res = [];
        for (let i = 0; i < this.digestLength; ++i) {
            res.push(state.data[i][0]);
        }
        return res;
    }
}
