# ShadeGPT.AI: rules for working in this repo

ShadeGPT.AI is a private, agentic trading platform on NEAR. See `README.md` for the architecture, setup and security model.

## Layout

- `packages/shared`: schemas, sealed-envelope crypto, guardrails (`guardrails.ts`), attestation and NEP-413 checks. Used by the browser, the server and the enclave.
- `agent`: the Shade Agent (tick loop, enclave keys, and market, execution and inference adapters: NEAR AI with end-to-end encryption by default, Phala Confidential AI as an opt-in)
- `app`: the Next.js UI and API
- `deploy`: Docker, compose, dstack config

## Commands

```sh
pnpm dev         # web on :3000 + agent
pnpm test
pnpm typecheck
pnpm lint
```

## Rules

1. **Keep `ROADMAP.md` current, but only for major milestones and high-level planning** — a new feature, a completed phase of work, a significant architecture or security decision, or a change to what's planned next. Whenever one of those finishes or the plan changes, update `ROADMAP.md` in the same change:
   - When you complete an item, move it to **Completed** with the completion date (YYYY-MM-DD) and the commit hash if there is one.
   - Put started but unfinished work under **In progress**, with its start date.
   - Add any follow-ups, open issues, future improvements or considerations you find under **Next up** or **Future features and improvements**.
   - Update the `_Last updated:_` date at the top.
   - Use real dates. Never guess one. Take it from the current date or from `git log`.
   - Minor UI fixes, small tweaks, copy changes and other small, self-contained changes do not need a `ROADMAP.md` entry.
2. **Guardrails are code, not the model.** Any trade-limit logic belongs in `packages/shared/src/guardrails.ts` and runs before signing. Reject over-limit trades. Never clamp them down.
3. **Never let plaintext strategy data reach the server.** The server stores only account ids, sealed blobs, timestamps and statuses. Logs carry counts only.
4. **Label sample data as sample data.** Any UI backed by mock or sample data must show a `PreviewNote` saying so until it is live.
5. **Keep integrations behind their adapters.** Every external service has a mock adapter. Real chain calls stay behind `EXECUTION_ENABLED`.
6. Run `pnpm typecheck` and `pnpm test` before calling a change done.
7. **The live trading agent runs from its own worktree: never touch it.** Since 2026-12-27 the Leverage Trader trades real money on mainnet from `/Users/sohilsingh/src/shadegpt-live`, on branch `live`, with its own database (`.data/`), env files and agent data. It runs under `pnpm dev`, so any file saved there restarts the live agent on that code.
   - Never edit, check out, stash, reset, rebase, build or run anything in `../shadegpt-live`, and never commit to or rebase the `live` branch. Read-only checks are fine: its `agent/.dev.log`, `curl localhost:8081/healthz`, and `agent/scripts/perp-wallet.ts` without `--day0` or `--sweep`.
   - The live app is `http://127.0.0.1:3001`, and its agent is on :8081. Never stop those processes.
   - Updating live is Sohil's decision each time: merge `main` into `live` and run `pnpm typecheck` and `pnpm test` there, then Sohil restarts it.
   - This folder is for development on devnet (`localhost:3000`, agent on :8080). Never set `SOLANA_CLUSTER=mainnet-beta` with `EXECUTION_ENABLED=1` here: this folder has the same root key as the live one, so it would sign for the same live wallet.
   - Other sessions work here too. For work on another branch, use a separate worktree (`git worktree add ../shadegpt-<topic> -b <branch>`). Never stash, reset or discard uncommitted changes you didn't make.
