// After `next build` with output: "standalone", copy the static assets next to server.js
// (Next leaves this to the deployer). In this pnpm workspace the server lands in
// .next/standalone/app/. Used by e2e tests and the Dockerfile.
import { cpSync, existsSync } from "node:fs";

const root = new URL("..", import.meta.url).pathname;
const server = [`${root}.next/standalone/app`, `${root}.next/standalone`].find((d) => existsSync(`${d}/server.js`));
if (!server) {
  console.error("No standalone server.js: run `next build` first.");
  process.exit(1);
}
cpSync(`${root}.next/static`, `${server}/.next/static`, { recursive: true });
if (existsSync(`${root}public`)) cpSync(`${root}public`, `${server}/public`, { recursive: true });
console.log(`standalone server ready: node ${server.slice(root.length)}/server.js`);
