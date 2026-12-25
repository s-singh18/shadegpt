# Vendored Arcium Rescue cipher

These files come from `@arcium-hq/client` 0.20.0-rc.4 (`src/cryptography/*`, `src/matrix.ts`,
`src/ctUtils.ts`, part of `src/utils.ts`). They are **GPL-3.0-only**, like the package.

The package itself can't be bundled into the browser: its single build imports Node's `crypto`,
`@solana/web3.js` and Anchor at the top level. So only the cipher is copied, with the imports moved
to `@noble` v2 and Node's `randomBytes` replaced by WebCrypto. The cipher's logic is unchanged.

`test/shadePool.test.ts` checks the copy against vectors produced by the real package
(`solana/pool/scripts/cipher-vectors.ts`). Re-run that script and the test whenever the
Arcium version changes.
