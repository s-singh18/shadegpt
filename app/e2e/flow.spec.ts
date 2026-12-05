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
  await expect(page.getByTestId("account-button")).toBeVisible();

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
  const agentUrl = page.url();
  await expect(page.getByTestId("agent-metrics")).toBeVisible();
  await page.goto("/agents/mine");
  await expect(page.getByTestId("strategy-list")).toContainText(`${CANARY} name`);

  // The agent proposes on its next tick; Copilot approvals live on the agent's own page.
  await page.goto(agentUrl);
  const card = page.getByTestId("approval-card").first();
  await expect(card).toContainText("USDC →", { timeout: 30_000 });
  await card.getByRole("button", { name: "Approve & sign" }).click();
  await expect(page.getByText("Approved. The enclave will re-check")).toBeVisible();

  // Executed on a later tick: the history and the agent's log show it, and the account sidebar
  // shows the new position.
  await expect(page.getByText("executed").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("receipt-list")).toContainText("simulated", { timeout: 20_000 });
  await page.getByTestId("account-button").click();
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

test("account sidebar opens from the header, with holdings, trading access and a hide toggle", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  const account = page.getByTestId("account-button");
  await expect(account).toBeVisible();
  const accountId = (await account.getAttribute("title"))!;

  await account.click();
  const drawer = page.getByRole("dialog", { name: "Account" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "wallet" })).toHaveAttribute("aria-selected", "true");
  await expect(drawer.getByText("Trading access")).toBeVisible();
  await expect(drawer.getByText(accountId)).toBeVisible();

  // Hide masks the account id, and survives a reload.
  await drawer.getByRole("button", { name: "Hide balances" }).click();
  await expect(drawer.getByText(accountId)).toHaveCount(0);
  await page.reload();
  await page.getByTestId("account-button").click();
  await expect(page.getByRole("dialog", { name: "Account" }).getByRole("button", { name: "Show balances" })).toBeVisible();

  await page.getByRole("dialog", { name: "Account" }).getByRole("tab", { name: "activity" }).click();
  await expect(page.getByText("Account activity")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Account" })).toBeHidden();

  // No top-level Approvals tab; the old routes redirect.
  await expect(page.getByRole("link", { name: "Approvals" })).toHaveCount(0);
  await page.goto("/approvals");
  await expect(page).toHaveURL(/\/agents\/mine$/);
});

test("internal endpoints refuse requests without the agent token", async ({ request }) => {
  expect((await request.get("/api/internal/work")).status()).toBe(401);
  expect((await request.post("/api/internal/results", { data: {} })).status()).toBe(401);
  expect((await request.get("/api/strategies")).status()).toBe(401);
});
