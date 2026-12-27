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
7. **This folder runs a live trading agent: never change its branch.** The Leverage Trader trades real money from `pnpm dev` in this checkout, on `main`. A checkout, switch, stash, reset or rebase here swaps the code out from under it and crashes it (this happened twice on 2026-12-27).
   - For work on another branch, use a separate worktree: `git worktree add ../shadegpt-<topic> -b <branch>`.
   - Never stash, reset or discard uncommitted changes you didn't make in this folder.
   - If you find this folder on another branch, stop and tell Sohil. Don't switch it back yourself.
