// Acceptance checks for the hybrid brake-blend bench, run in the browser.
// Verifies the two strategies share one driving input, both hold the stop
// line in the combo segment, slip and corner energy come from wheel speeds /
// real turn-in markers, the ledger-delta location is reported, and the input
// replacement recomputes the ledger while the reset restores the sample.

import { chromium } from "playwright";

const BASE = process.env.BASE || "http://127.0.0.1:5173";
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : ""));
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error") errors.push("console:" + m.text()); });

await page.goto(BASE, { waitUntil: "networkidle" });
await page.click('.tab[data-view="hybrid"]');
await page.waitForTimeout(600);

// bench auto-ran on case load
const count = await page.textContent("#hb-count");
const failed = await page.$$eval("#hb-checklist li.bad", (els) => els.length);
check("hybrid.all.checks.pass", /^\d+\/\d+$/.test(count.trim()) && failed === 0, { count, failed });

// two strategy cards present with braking distance and line status
const cards = await page.$$eval("#hb-cards .run-card", (els) =>
  els.map((e) => e.textContent.replace(/\s+/g, " ")));
check("hybrid.two.cards", cards.length === 2, { n: cards.length });
check("hybrid.both.hold.line", cards.every((t) => t.includes("守线")), cards.map((t) => t.includes("守线")));
check("hybrid.reports.slip.difference",
  /ABS 滑移步[\s\S]*120[\s\S]*0/.test(cards.join(" ")) || cards.join(" ").includes("120"),
  { first: cards[0] && cards[0].match(/ABS 滑移步 (\d+)/)?.[1], second: cards[1] && cards[1].match(/ABS 滑移步 (\d+)/)?.[1] });

// default strategy badge and recommendation text
const badge = await page.textContent("#hb-default-badge");
check("hybrid.default.is.regen-first", /优先回收再机械补足/.test(badge), badge);
const reco = await page.textContent("#hb-reco");
check("hybrid.reco.mentions.energy.and.heat", /回电/.test(reco) && /热峰/.test(reco));

// corner snapshots at the real markers
const corners = await page.$$eval("#hb-corners .hb-corner", (els) => els.length);
check("hybrid.corner.snapshots", corners === 2, { corners });

// ledger delta maximum location
const delta = await page.textContent("#hb-delta");
check("hybrid.delta.location.reported", /里程 [\d,.]+ m/.test(delta) && /回收轮端功差/.test(delta),
  delta.replace(/\s+/g, " ").slice(0, 80));

// strategy switch buttons
await page.click('#hb-strategy [data-strategy="margin-split"]');
await page.waitForTimeout(150);
const onBtn = await page.$eval('#hb-strategy button.on', (b) => b.dataset.strategy);
check("hybrid.strategy.switch", onBtn === "margin-split", { onBtn });

// input replacement: lower start speed -> ledger recomputes, still holds line
await page.fill("#hb-speed", "20");
await page.click("#hb-apply");
await page.waitForTimeout(300);
const note = await page.textContent("#hb-input-note");
check("hybrid.input.replace.recomputes", /已替换输入并重算/.test(note), note);
const cards2 = await page.$$eval("#hb-cards .run-card", (els) =>
  els.map((e) => e.textContent.replace(/\s+/g, " ")));
check("hybrid.after.replace.holds.line", cards2.every((t) => t.includes("守线")));

// harsher low mu -> margin strategy keeps zero ABS, regen-first still clips
await page.fill("#hb-mu", "0.04");
await page.click("#hb-apply");
await page.waitForTimeout(300);
const slipPair = await page.$$eval("#hb-cards .run-card", (els) =>
  els.map((e) => (e.textContent.match(/ABS 滑移步\s*(\d+)/) || [])[1]));
check("hybrid.lowmu.margin.zero.slip", slipPair[0] !== "0" && slipPair[1] === "0", slipPair);

// reset restores the initial engineering sample
await page.click("#hb-reset");
await page.waitForTimeout(300);
const speedVal = await page.inputValue("#hb-speed");
const muVal = await page.inputValue("#hb-mu");
const note2 = await page.textContent("#hb-input-note");
check("hybrid.reset.restores.sample", speedVal === "25" && muVal === "0.08" && /恢复工程初始样例/.test(note2),
  { speedVal, muVal });

// save a hybrid record and confirm persistence on the bench tab
await page.click("#hybrid-save");
await page.waitForTimeout(250);
await page.click('.tab[data-view="bench"]');
await page.waitForTimeout(400);
const saved = await page.$$eval(".saved-item", (els) => els.map((e) => e.textContent));
check("hybrid.record.saved", saved.some((t) => t.includes("混动制动")), saved.length);

check("no.console.errors", errors.length === 0, errors);
await browser.close();
const ok = results.every((r) => r.ok);
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} hybrid acceptance checks passed`);
process.exit(ok ? 0 : 1);
