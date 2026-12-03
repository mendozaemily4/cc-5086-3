// Acceptance checks for the brief, run in the browser.
// Asserts the on-screen ledger for the full and near-full descents matches the
// physics, that storage never exceeds pack capacity / wheel work, and that the
// saved record ties the result to its inputs.

import { chromium } from "playwright";

const BASE = process.env.BASE || "http://127.0.0.1:5173";
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log((ok ? "PASS " : "FAIL ") + name + (detail ? "  " + JSON.stringify(detail) : ""));
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errors.push("console:" + m.text()); });

await page.goto(BASE, { waitUntil: "networkidle" });

async function settleOn(socStart) {
  await page.click('.tab[data-view="start"]');
  await page.waitForTimeout(120);
  await page.click(socStart ? "#start-near" : "#start-full");
  await page.waitForTimeout(150);
  await page.click("#btn-finish");
  await page.waitForTimeout(250);
}

const num = (s) => Number(s.replace(/[^0-9.\-]/g, ""));

// ---- full descent ----------------------------------------------------------
await settleOn(false);
const full = await page.evaluate(() => ({
  soc: document.querySelector("#hud-soc").textContent,
  wheel: document.querySelector("#led-wheel").textContent,
  regen: document.querySelector("#led-regenwheel").textContent,
  stored: document.querySelector("#led-stored").textContent,
  mech: document.querySelector("#led-mech").textContent,
  residual: document.querySelector("#led-residual").textContent,
}));
check("full.start.soc.0.200", num(full.soc) === 0.2, full.soc);
check("full.regen.wheel.zero", num(full.regen) === 0, full.regen);
check("full.stored.zero", num(full.stored) === 0, full.stored);
check("full.wheel.1.296MJ", Math.abs(num(full.wheel) - 1.296) < 0.002, full.wheel);
check("full.mech.equals.wheel", Math.abs(num(full.mech) - num(full.wheel)) < 0.002, { mech: full.mech, wheel: full.wheel });
check("full.seal.zero", num(full.residual) === 0, full.residual);

// ---- near-full descent -----------------------------------------------------
await settleOn(true);
const near = await page.evaluate(() => ({
  soc: document.querySelector("#hud-soc").textContent,
  wheel: document.querySelector("#led-wheel").textContent,
  regen: document.querySelector("#led-regenwheel").textContent,
  stored: document.querySelector("#led-stored").textContent,
  mech: document.querySelector("#led-mech").textContent,
  residual: document.querySelector("#led-residual").textContent,
}));
check("near.soc.fills.to.0.200", num(near.soc) === 0.2, near.soc);
check("near.stored.0.0500kwh", Math.abs(num(near.stored) - 0.05) < 0.0005, near.stored);
check("near.regen.wheel.0.200MJ", Math.abs(num(near.regen) - 0.2) < 0.002, near.regen);
check("near.mech.1.096MJ", Math.abs(num(near.mech) - 1.096) < 0.002, near.mech);
check("near.regen.plus.mech.equals.wheel",
  Math.abs(num(near.regen) + num(near.mech) - num(near.wheel)) < 0.003,
  { regen: near.regen, mech: near.mech, wheel: near.wheel });
check("near.storage.le.wheel", num(near.stored) * 3600 <= num(near.wheel) * 1e6, { stored: near.stored, wheel: near.wheel });
check("near.seal.zero", num(near.residual) === 0, near.residual);

// ---- save record ties result to inputs ------------------------------------
await page.click("#btn-save");
await page.waitForTimeout(200);
await page.click('.tab[data-view="bench"]');
await page.waitForTimeout(400);
const rec = await page.evaluate(() => {
  const el = document.querySelector(".saved-item.game, .saved-item");
  return el ? { text: el.textContent, digest: document.querySelector(".saved-item .digest")?.textContent } : null;
});
check("record.saved.with.digest", !!(rec && rec.digest && rec.digest.startsWith("输入+结果摘要")), rec && rec.digest);
check("record.includes.inputs", !!(rec && /SOC 0\.150/.test(rec.text) && /踏板 18%/.test(rec.text)), rec && rec.text.slice(0, 70));

// ---- bench verification ----------------------------------------------------
const bench = await page.evaluate(() => ({
  count: document.querySelector("#bench-count").textContent,
  failed: document.querySelectorAll("#checklist li.bad").length,
  footer: document.querySelector("#foot-ok").textContent,
}));
check("bench.all.checks.pass", bench.failed === 0 && bench.count === "39/39", bench);
check("bench.footer.ok", /39\/39 通过/.test(bench.footer), bench.footer);

check("no.console.errors", errors.length === 0, errors);
await browser.close();
const allOk = results.every((r) => r.ok);
console.log(`\n${results.filter(r=>r.ok).length}/${results.length} acceptance checks passed`);
process.exit(allOk ? 0 : 1);
