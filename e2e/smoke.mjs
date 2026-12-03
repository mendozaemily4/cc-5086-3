import { chromium } from "playwright";

const BASE = process.env.BASE || "http://127.0.0.1:5173";
const out = [];
const log = (...a) => { out.push(a.join(" ")); console.log(...a); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

await page.goto(BASE, { waitUntil: "networkidle" });
await page.waitForTimeout(300);

// --- entry screen ---
const startVisible = await page.isVisible("#view-start");
const title = await page.textContent("h1");
log("entry visible:", startVisible, "| title:", title.trim());

// --- full start, step through a few steps ---
await page.click("#start-full");
await page.waitForTimeout(200);
for (let i = 0; i < 5; i++) await page.click("#btn-step");
await page.waitForTimeout(100);
const socFull = await page.textContent("#hud-soc");
const regenN = await page.textContent("#split-regen-n");
const mechN = await page.textContent("#split-mech-n");
const limiter = await page.textContent("#limiter");
log("FULL after 5 steps: soc", socFull, "regenN", regenN, "mechN", mechN, "limiter", limiter);

// finish the full run
await page.click("#btn-finish");
await page.waitForTimeout(250);
const settleVisible = await page.isVisible("#settle");
const settleNote = (await page.textContent("#settle-note")).replace(/\s+/g, " ");
log("FULL settle visible:", settleVisible);
log("FULL note:", settleNote);
const cellVals = await page.$$eval("#settle-grid .settle-cell", els =>
  els.map(e => e.querySelector("label").textContent + "=" + e.querySelector("b").textContent));
log("FULL cells:", cellVals.join(" | "));

// --- near start ---
await page.click('.tab[data-view="start"]');
await page.waitForTimeout(150);
await page.click("#start-near");
await page.waitForTimeout(200);
await page.click("#btn-finish");
await page.waitForTimeout(250);
const nearNote = (await page.textContent("#settle-note")).replace(/\s+/g, " ");
log("NEAR note:", nearNote);
const nearCells = await page.$$eval("#settle-grid .settle-cell", els =>
  els.map(e => e.querySelector("label").textContent + "=" + e.querySelector("b").textContent));
log("NEAR cells:", nearCells.join(" | "));

// --- save game record ---
await page.click("#btn-save");
await page.waitForTimeout(150);

// --- bench ---
await page.click('.tab[data-view="bench"]');
await page.waitForTimeout(600);
const count = await page.textContent("#bench-count");
const failedChecks = await page.$$eval("#checklist li.bad", els => els.length);
log("BENCH count:", count, "failedChecks:", failedChecks);
const foot = await page.textContent("#foot-ok");
log("footer:", foot);
const runCards = await page.$$eval(".run-card", els => els.length);
log("run cards:", runCards);
const ledgerRows = await page.$$eval(".run-card table tr td:first-child", els => els.length);
log("ledger rows total:", ledgerRows);

// bench save
await page.click("#bench-save");
await page.waitForTimeout(300);
const savedCount = await page.textContent("#saved-count");
const savedItems = await page.$$eval(".saved-item .digest", els => els.map(e => e.textContent));
log("saved count:", savedCount);
log("saved digests:", savedItems.map(s => s.slice(0, 40)).join(" || "));

// --- reload persistence ---
await page.reload({ waitUntil: "networkidle" });
await page.click('.tab[data-view="bench"]');
await page.waitForTimeout(500);
const persisted = await page.textContent("#saved-count");
log("persisted saved count:", persisted);

// --- regression: replay bench -> game ---
const reopenBtn = page.locator(".run-card.full .run-card-actions button");
await reopenBtn.click();
await page.waitForTimeout(200);
log("reopen full -> game visible:", await page.isVisible("#view-game"), "mode:", await page.textContent("#stage-mode"));

await page.screenshot({ path: "/tmp/shot-bench.png", fullPage: true });
await page.click('.tab[data-view="start"]');
await page.waitForTimeout(400);
await page.screenshot({ path: "/tmp/shot-entry.png", fullPage: true });
await page.click('.tab[data-view="game"]');
await page.waitForTimeout(300);
await page.screenshot({ path: "/tmp/shot-game.png", fullPage: true });

log("ERRORS:", errors.length ? errors.join("\n") : "none");
await browser.close();
if (errors.length) process.exit(1);
