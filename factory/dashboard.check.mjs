// Dashboard check: node factory/dashboard.check.mjs
//
// Serves factory/ on an ephemeral 127.0.0.1 port (Node's http module, read-only, GET
// only), drives system Chrome through the repo's playwright
// (chromium.launch({ channel: "chrome" })), and asserts the dashboard behaviours on
// factory/fixtures/board.sample.json, then loads the live board.json. Exits non-zero
// on any failure. FACTORY_BOARD=<path> serves that file as /board.json instead of
// factory/board.json (read-only), so a worktree can check the main checkout's live board.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = dirname(fileURLToPath(import.meta.url));
const LIVE_BOARD = resolve(process.env.FACTORY_BOARD || join(ROOT, "board.json"));
const FIXTURE_REL = "fixtures/board.sample.json";
const fixture = JSON.parse(readFileSync(join(ROOT, FIXTURE_REL), "utf8"));
const TYPES = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".md": "text/markdown; charset=utf-8" };

const server = createServer(async (req, res) => {
  try {
    if (req.method !== "GET") { res.writeHead(405).end(); return; }
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const file = path === "/board.json" ? LIVE_BOARD : resolve(ROOT, "." + path);
    if (file !== LIVE_BOARD && !file.startsWith(ROOT + sep)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const origin = `http://127.0.0.1:${server.address().port}`;

const failures = [];
const check = (ok, msg) => { console.log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failures.push(msg); };

const browser = await chromium.launch({ channel: "chrome", headless: true });

async function open(query, now, colorScheme = "light") {
  const page = await browser.newPage({ colorScheme });
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  if (now) await page.clock.setFixedTime(new Date(now));
  await page.goto(`${origin}/dashboard.html${query}`);
  await page.waitForFunction(() => !document.getElementById("meta").textContent.startsWith("loading"));
  return { page, errors };
}

try {
  // ---- fixture board ------------------------------------------------------
  const { page, errors } = await open(`?board=${FIXTURE_REL}`, fixture.fixtureNow);
  const strip = page.locator("#waiting");
  check(await strip.isVisible(), "Waiting on you strip is visible");
  const stripText = await strip.innerText();
  const waitingJobs = fixture.jobs.filter((j) => ["ready", "needs-human"].includes(j.stage));
  for (const j of waitingJobs) {
    const item = page.locator(`#waiting .wait-item[data-id="${j.id}"]`);
    const text = await item.innerText();
    check(text.includes(`/factory approve ${j.id}`), `strip shows /factory approve ${j.id}`);
    check(text.includes(`git diff ${fixture.base}...factory/${j.id}`), `strip shows git diff for ${j.id}`);
    check(text.includes(`/factory rework ${j.id} <note>`) && text.includes(`/factory discard ${j.id}`), `strip shows rework/discard for ${j.id}`);
    check(/waiting \d+(m|h \d+m|d \d+h)/.test(text), `strip shows waited duration for ${j.id}`);
    check(await item.locator("button[data-copy]").count() === 4, `strip has 4 copy buttons for ${j.id}`);
  }
  check(stripText.includes("waiting 1h 30m"), "ready job waited 1h 30m (from waitingSince)");
  check(stripText.includes("read decision.md: approver escalated"), "strip shows the job's action line");
  check(stripText.includes("waiting 3h 0m"), "job without waitingSince falls back to updated (3h 0m)");
  check(stripText.includes("review rounds exhausted"), "job without action shows its note as the reason");

  const cardText = async (id) => page.locator(`.card[data-id="${id}"]`).innerText();
  const build = await cardText("104-build-fresh");
  check(build.includes("builder") && build.includes("12m"), "build card shows agent name and elapsed time (builder, 12m)");
  check(!build.includes("stale?"), "fresh build card is not stale");
  const stale = await cardText("105-review-stale");
  check(stale.includes("stale?"), "agent running for 2h shows stale?");
  check((await cardText("106-spec-no-agent")).includes("stale?"), "card with no agent and old updated shows stale?");
  check(!(await cardText("101-ready-sample")).includes("stale?"), "waiting cards are never stale-tagged");

  const alert = page.locator('.card[data-id="102-escalated-sample"] .alert');
  check(await alert.isVisible(), "alert line is visible");
  const color = await alert.evaluate((el) => getComputedStyle(el).color);
  check(/rgb\((180|255), (65|154), (15|107)\)/.test(color), `alert line is red/orange (${color})`);
  const escaped = page.locator('.card[data-id="105-review-stale"] .alert');
  check((await escaped.innerText()).includes("<b>no spec</b>") && (await escaped.locator("b").count()) === 0,
    "alert text is escaped, not rendered as HTML");

  check((await cardText("107-merged-pushed")).includes("pushed") && !(await cardText("107-merged-pushed")).includes("not pushed"), "merged+pushed card shows pushed");
  check((await cardText("108-merged-local")).includes("not pushed"), "merged card shows not pushed");
  check((await cardText("109-merged-unknown")).includes("push unknown"), "merged card without pushed shows push unknown");
  check((await page.locator("#meta").innerText()).includes(FIXTURE_REL), "meta names the loaded fixture board");
  check(await page.locator('#board [role="alert"], #board [aria-live]').count() === 0,
    "standing alert lines are not live regions (no re-announce on each 3s poll)");
  // ---- risk routing: type/risk/context lines, selected chips, spec-approval --------
  const low = await cardText("112-low-copy");
  check(low.includes("LOW · copy"), "LOW card shows risk · jobType");
  check(low.includes("ctx: ui-guidelines"), "LOW card shows its ctx: line");
  check(await page.locator('.card[data-id="112-low-copy"] .chip').count() === 1, "LOW card with reviewers [code] renders exactly one chip");
  check(await page.locator('.card[data-id="101-ready-sample"] .chip').count() === 4, "job without reviewers still renders four chips");
  check(!(await cardText("101-ready-sample")).includes("ctx:"), "job without context has no ctx: line");
  const crit = await cardText("111-critical-spec-approval");
  check(crit.includes("CRITICAL · infra") && crit.includes("ctx: product-rules, security-rules, deployment-rules, lessons"), "CRITICAL card shows risk, type and ctx");
  check(await page.locator('.col.you .card[data-id="111-critical-spec-approval"]').count() === 1, "spec-approval job is in the Waiting for you column");
  const specItem = page.locator('#waiting .wait-item[data-id="111-critical-spec-approval"]');
  const specText = await specItem.innerText();
  check(specText.includes("/factory approve 111-critical-spec-approval"), "strip shows /factory approve for the spec-approval job");
  check(specText.includes("/factory discard 111-critical-spec-approval"), "strip shows /factory discard for the spec-approval job");
  check(!specText.includes("git diff") && !specText.includes("/factory rework"), "spec-approval strip item has no git diff or rework command");
  check(specText.includes("CRITICAL: approve the spec before build"), "spec-approval default reason is shown");
  check(await specItem.locator("button[data-copy]").count() === 2, "spec-approval strip item has 2 copy buttons");
  const diffItem = await page.locator('#waiting .wait-item[data-id="113-critical-after-diff"]').innerText();
  check(diffItem.includes("/factory rework 113-critical-after-diff <note>") && diffItem.includes("/factory approve 113-critical-after-diff")
    && diffItem.includes("/factory discard 113-critical-after-diff") && !diffItem.includes("git diff"),
    "built spec-approval job offers approve, rework and discard");
  check(errors.length === 0, `fixture: zero page/console errors ${errors.length ? JSON.stringify(errors) : ""}`);
  await page.close();

  // ---- WCAG AA contrast (>= 4.5:1) for the new small text, light and dark --------
  for (const scheme of ["light", "dark"]) {
    const { page: p, errors: errs } = await open(`?board=${FIXTURE_REL}`, fixture.fixtureNow, scheme);
    const ratios = await p.evaluate(() => {
      const rgb = (c) => (c.match(/[\d.]+/g) || []).map(Number);
      const lum = ([r, g, b]) => {
        const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
        return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
      };
      const bgOf = (el) => {
        for (let e = el; e; e = e.parentElement) {
          const c = rgb(getComputedStyle(e).backgroundColor);
          if (c.length >= 3 && (c.length < 4 || c[3] === 1)) return c;
        }
        return rgb(getComputedStyle(document.body).backgroundColor);
      };
      const out = {};
      for (const sel of [".waiting h2", ".card .push.no", ".card[data-id='102-escalated-sample'] .alert", ".card[data-id='105-review-stale'] .alert", ".card[data-id='112-low-copy'] .route", ".card[data-id='111-critical-spec-approval'] .route"]) {
        const el = document.querySelector(sel);
        if (!el) { out[sel] = 0; continue; }
        const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(bgOf(el))];
        out[sel] = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      }
      return out;
    });
    for (const [sel, r] of Object.entries(ratios))
      check(r >= 4.5, `${scheme}: contrast of ${sel} is ${r.toFixed(2)}:1 (>= 4.5)`);
    check(errs.length === 0, `${scheme}: zero page/console errors ${errs.length ? JSON.stringify(errs) : ""}`);
    await p.close();
  }

  // ---- ?board= rejects traversal, absolute and URL values -----------------------
  for (const bad of ["../board.json", "/etc/x.json", "https://example.com/x.json", "fixtures/../board.json", "Board.JSON"]) {
    const { page: p, errors: errs } = await open(`?board=${encodeURIComponent(bad)}`);
    const meta = await p.locator("#meta").innerText();
    check(meta.includes("invalid ?board= value"), `?board=${bad} is rejected`);
    check(errs.length === 0, `?board=${bad}: zero page/console errors ${errs.length ? JSON.stringify(errs) : ""}`);
    await p.close();
  }

  // ---- live board ---------------------------------------------------------------
  const live = await open("");
  const liveMeta = await live.page.locator("#meta").innerText();
  check(liveMeta.startsWith("base:"), `live board.json renders (${LIVE_BOARD})`);
  check(live.errors.length === 0, `live board: zero page/console errors ${live.errors.length ? JSON.stringify(live.errors) : ""}`);
  await live.page.close();
} catch (err) {
  failures.push(String(err?.stack || err));
  console.error(err);
} finally {
  await browser.close();
  server.close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall dashboard checks passed");
process.exit(failures.length ? 1 : 0);
