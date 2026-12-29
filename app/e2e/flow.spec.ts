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
  await page.getByTestId("dev-wallet").click();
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
  // The list is reloaded before navigating, so the new agent's page renders straight away (no
  // "No agent here." flash) and the alert pops up over it.
  await expect(page.getByTestId("agent-metrics")).toBeVisible();
  await expect(page.getByText("No agent here.")).toHaveCount(0);
  await expect(page.getByTestId("toast").filter({ hasText: "Agent sealed and activated" })).toBeVisible();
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
  // The second-stage alert: the watcher saw the approval move to executed on the agent's tick.
  await expect(page.getByTestId("toast").filter({ hasText: "Trade executed" })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("receipt-list")).toContainText("simulated", { timeout: 20_000 });
  await page.getByTestId("account-button").click();
  // The agent runs on the mock ledger (MARKET=mock), so the drawer's holdings are its sealed
  // snapshot, which now holds the SOL it bought, and the drawer labels them as sample balances.
  await expect(page.getByTestId("balance-card")).toContainText("SOL");
  await expect(page.getByRole("dialog", { name: "Account" })).toContainText("mock ledger");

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

test("account sidebar opens from the header, with holdings, the trading account and a hide toggle", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await page.getByTestId("dev-wallet").click();
  const account = page.getByTestId("account-button");
  await expect(account).toBeVisible();
  const accountId = (await account.getAttribute("title"))!;

  await account.click();
  const drawer = page.getByRole("dialog", { name: "Account" });
  await expect(drawer).toBeVisible();
  await expect(drawer.getByRole("tab", { name: "wallet" })).toHaveAttribute("aria-selected", "true");
  // The Solana account: the connected wallet, the user's private balance, and the agent's access to it.
  await expect(drawer.getByTestId("wallet-holdings")).toBeVisible();
  await expect(drawer.getByRole("region", { name: "Private balance" })).toBeVisible();
  await expect(drawer.getByText("Agent access")).toBeVisible();
  // By role: the "Connected" alert names the account too, and it renders inside the open drawer.
  await expect(drawer.getByRole("button", { name: accountId })).toBeVisible();

  // The left edge drags to resize, between the default width and 45% of the window.
  await page.setViewportSize({ width: 1600, height: 900 });
  const handle = drawer.getByRole("separator", { name: "Resize Account panel" });
  const drawerWidth = () => drawer.evaluate((d) => (d as HTMLElement).offsetWidth);
  const dragTo = async (x: number) => {
    await handle.hover();
    await page.mouse.down();
    await page.mouse.move(x, 450, { steps: 5 });
    await page.mouse.up();
  };
  await expect.poll(drawerWidth).toBe(448);
  await dragTo(100);
  await expect.poll(drawerWidth).toBe(720);
  await page.screenshot({ path: test.info().outputPath("drawer-wide.png") });
  await dragTo(1500);
  await expect.poll(drawerWidth).toBe(448);
  await expect(drawer).toBeVisible();
  await handle.press("ArrowLeft");
  await expect.poll(drawerWidth).toBe(480);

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
