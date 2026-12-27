// The agent's bundle (dist/main.mjs) loads Orca's math core, which is WASM read from next to the
// code (readFileSync(join(__dirname, ...))). esbuild can't inline it, so copy it beside the bundle.
// The Dockerfile copies it into the image next to main.mjs.
import { copyFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
// whirlpools-core is a dependency of @orca-so/whirlpools, not ours: resolve it from there.
const fromOrca = createRequire(require.resolve("@orca-so/whirlpools"));
const coreDir = join(dirname(fromOrca.resolve("@orca-so/whirlpools-core/package.json")), "dist", "nodejs");
const files = readdirSync(coreDir).filter((f) => f.endsWith(".wasm"));
if (!files.length) throw new Error(`no .wasm in ${coreDir}`);
for (const f of files) copyFileSync(join(coreDir, f), join("dist", f));
console.log(`copied ${files.join(", ")} to dist/`);
