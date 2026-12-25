// @ts-nocheck -- vendored verbatim; this repo's noUncheckedIndexedAccess would need logic edits. Golden-tested instead.
// Vendored from @arcium-hq/client 0.20.0-rc.4 (GPL-3.0-only, https://github.com/arcium-hq/arcium-tooling).
// Imports adjusted for @noble v2 and this flat folder; logic unchanged. See ./README.md.
/**
 * Convert a bigint to an array of bits (least significant to most significant, in 2's complement representation).
 * @param x - Bigint to convert.
 * @param binSize - Number of bits to use in the representation.
 * @returns Array of booleans representing the bits of x.
 */
function toBinLE(x: bigint, binSize: bigint): boolean[] {
    const res: boolean[] = [];
    for (let i = 0; i < binSize; ++i) {
        res.push(ctSignBit(x, BigInt(i)));
    }
    return res;
}

/**
 * Convert an array of bits (least significant to most significant, in 2's complement representation) to a bigint.
 * @param xBin - Array of bits to convert.
 * @returns Bigint represented by the bit array.
 */
function fromBinLE(xBin: boolean[]): bigint {
    let res = 0n;
    for (let i = 0; i < xBin.length - 1; ++i) {
        res |= BigInt(xBin[i]) << BigInt(i);
    }
    return res - (BigInt(xBin[xBin.length - 1]) << BigInt(xBin.length - 1));
}

/**
 * Binary adder between x and y (assumes xBin and yBin are of the same length and large enough to represent the sum).
 * @param xBin - First operand as a bit array.
 * @param yBin - Second operand as a bit array.
 * @param carryIn - Initial carry-in value.
 * @param binSize - Number of bits to use in the operation.
 * @returns Sum as a bit array.
 */
function adder(xBin: boolean[], yBin: boolean[], carryIn: boolean, binSize: bigint): boolean[] {
    const res: boolean[] = [];
    let carry: boolean = carryIn;
    for (let i = 0; i < binSize; ++i) {
        // res[i] = xBin[i] XOR yBin[i] XOR carry
        const yXorCarry = yBin[i] !== carry;
        res.push(xBin[i] !== yXorCarry);
        // newCarry = (xBin[i] AND yBin[i]) XOR (xBin[i] AND carry) XOR (yBin[i] AND carry)
        //          = (yBin[i] XOR carry) ? xBin[i] : yBin[i]
        const newCarry = yBin[i] !== (yXorCarry && (xBin[i] !== yBin[i]));
        carry = newCarry;
    }
    return res;
}

/**
 * Constant-time addition of two bigints, using 2's complement representation.
 * @param x - First operand.
 * @param y - Second operand.
 * @param binSize - Number of bits to use in the operation.
 * @returns Sum as a bigint.
 */
export function ctAdd(x: bigint, y: bigint, binSize: bigint): bigint {
    const resBin = adder(toBinLE(x, binSize), toBinLE(y, binSize), false, binSize);
    return fromBinLE(resBin);
}

/**
 * Constant-time subtraction of two bigints, using 2's complement representation.
 * @param x - First operand.
 * @param y - Second operand.
 * @param binSize - Number of bits to use in the operation.
 * @returns Difference as a bigint.
 */
export function ctSub(x: bigint, y: bigint, binSize: bigint): bigint {
    const yBin = toBinLE(y, binSize);
    const yBinNot: boolean[] = [];
    for (let i = 0; i < binSize; ++i) {
        yBinNot.push(yBin[i] === false);
    }
    const resBin = adder(toBinLE(x, binSize), yBinNot, true, binSize);
    return fromBinLE(resBin);
}

/**
 * Return the sign bit of a bigint in constant time.
 * @param x - Bigint to check.
 * @param binSize - Bit position to check (typically the highest bit).
 * @returns True if the sign bit is set, false otherwise.
 */
export function ctSignBit(x: bigint, binSize: bigint): boolean {
    return ((x >> binSize) & 1n) === 1n;
}

/**
 * Constant-time less-than comparison for two bigints.
 * @param x - First operand.
 * @param y - Second operand.
 * @param binSize - Number of bits to use in the operation.
 * @returns True if x < y, false otherwise.
 */
export function ctLt(x: bigint, y: bigint, binSize: bigint): boolean {
    return ctSignBit(ctSub(x, y, binSize), binSize);
}

/**
 * Constant-time select between two bigints based on a boolean condition.
 * @param b - Condition; if true, select x, otherwise select y.
 * @param x - Value to select if b is true.
 * @param y - Value to select if b is false.
 * @param binSize - Number of bits to use in the operation.
 * @returns Selected bigint.
 */
export function ctSelect(b: boolean, x: bigint, y: bigint, binSize: bigint): bigint {
    return ctAdd(y, BigInt(b) * (ctSub(x, y, binSize)), binSize);
}

/**
 * Check if a bigint fits in the range -2^binSize <= x < 2^binSize.
 * Not constant-time for arbitrary x, but is constant-time for all inputs for which the function returns true.
 * If you assert your inputs satisfy verifyBinSize(x, binSize), you need not care about the non constant-timeness of this function.
 * @param x - Bigint to check.
 * @param binSize - Number of bits to use in the check.
 * @returns True if x fits in the range, false otherwise.
 */
export function verifyBinSize(x: bigint, binSize: bigint): boolean {
    const bin = (x >> binSize).toString(2);
    return bin === '0' || bin === '-1';
}
