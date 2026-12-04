// Connect → seal a strategy → the agent proposes → approve with a wallet signature → the trade
// executes on the mock market → receipts decrypt in the browser. Then: no plaintext anywhere on
// the server side (database file and both logs).
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { E2E_DIR } from "../playwright.config";

const CANARY = "ZEBRA-CANARY-7731";

test("copilot flow end to end, with nothing readable server-side", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("enclave-badge")).toContainText("Dev enclave", { timeout: 30_000 });

  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();

  // Create a financial agent: brief it, set its levers, seal it.
  await page.goto("/agents/new?type=financial");
  await page.getByLabel("Strategy name").fill(`${CANARY} name`);
  await page.getByLabel("Trading thesis").fill(`${CANARY}: accumulate SOL when sentiment is fearful, take profit at 15%.`);
  await page.getByLabel("USDC reserve floor").fill("1000");
  // A too-big preview trade is flagged by the same guardrails the enclave runs.
  await page.getByLabel("Preview amount (USD)").fill("5000");
  await expect(page.getByTestId("guardrail-violations")).toContainText("max trade size");
  await page.getByRole("button", { name: "Seal & activate" }).click();
  await expect(page).toHaveURL(/\/agents\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("agent-metrics")).toBeVisible();
  await page.goto("/agents/mine");
  await expect(page.getByTestId("strategy-list")).toContainText(`${CANARY} name`);

  // The agent proposes on its next tick.
  await page.goto("/approvals");
  const card = page.getByTestId("approval-card").first();
  await expect(card).toContainText("USDC →", { timeout: 30_000 });
  await card.getByRole("button", { name: "Approve & sign" }).click();
  await expect(page.getByText("Approved. The enclave will re-check")).toBeVisible();

  // Executed on a later tick: the history shows it, and the vault shows the new position.
  await expect(page.getByText("executed").first()).toBeVisible({ timeout: 30_000 });
  await page.goto("/vault");
  await expect(page.getByTestId("receipt-list")).toContainText("simulated", { timeout: 20_000 });
  await expect(page.getByTestId("balance-card")).toContainText("SOL");

  // Server side: the database and logs never saw the thesis, the name, or any decision.
  await page.waitForTimeout(3000); // let a final tick land
  const files = fs.readdirSync(E2E_DIR, { recursive: true }).map((f) => path.join(E2E_DIR, String(f)));
  const db = files.filter((f) => /shade\.sqlite/.test(f));
  const logs = files.filter((f) => f.endsWith(".log"));
  expect(db.length).toBeGreaterThan(0);
  for (const f of [...db, ...logs]) {
    if (!fs.statSync(f).isFile()) continue;
    const content = fs.readFileSync(f).toString("latin1");
    expect(content, f).not.toContain(CANARY);
    expect(content, f).not.toContain("accumulate SOL");
    expect(content, f).not.toContain("reasoning");
  }
});

test("internal endpoints refuse requests without the agent token", async ({ request }) => {
  expect((await request.get("/api/internal/work")).status()).toBe(401);
  expect((await request.post("/api/internal/results", { data: {} })).status()).toBe(401);
  expect((await request.get("/api/strategies")).status()).toBe(401);
});
