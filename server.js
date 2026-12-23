const crypto = require("crypto");
const express = require("express");
const { chromium } = require("playwright");

const app = express();

const PORT = process.env.PORT || 10000;
const BASE_URL = (process.env.LAMIX_BASE_URL || "https://panel.lamix.org").replace(/\/$/, "");
const LOGIN_URL = process.env.LAMIX_LOGIN_URL || `${BASE_URL}/login`;
const CLI_SEARCH_PATH = process.env.LAMIX_CLI_SEARCH_PATH || "/cli-search";
const USERNAME = process.env.LAMIX_USERNAME;
const PASSWORD = process.env.LAMIX_PASSWORD;
const API_SECRET = process.env.API_SECRET;

const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 30000);
const KEEPALIVE_MS = Number(process.env.KEEPALIVE_MS || 600000);
const NAV_TIMEOUT_MS = Number(process.env.NAV_TIMEOUT_MS || 60000);
const SEARCH_TIMEOUT_MS = Number(process.env.SEARCH_TIMEOUT_MS || 15000);
const SETTLE_MS = Number(process.env.SETTLE_MS || 40);
const SAME_TABLE_GRACE_MS = Number(process.env.SAME_TABLE_GRACE_MS || 800);
const RECYCLE_AFTER = Number(process.env.RECYCLE_AFTER || 300);
const BLOCK_CSS = process.env.BLOCK_CSS === "1";

if (!USERNAME || !PASSWORD) console.error("[startup] Missing LAMIX_USERNAME or LAMIX_PASSWORD.");
if (!API_SECRET) console.error("[startup] Missing API_SECRET. Requests will be rejected.");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const BLOCKED_TYPES = new Set(
  BLOCK_CSS ? ["image", "font", "media", "texttrack", "stylesheet"] : ["image", "font", "media", "texttrack"]
);

let browser = null;
let context = null;
let page = null; // the single warm CLI search page
let hasSearchBtn = false;
let starting = null;
let queue = Promise.resolve(); // sequential queue: one search at a time

let activeSearches = 0;
let lastActivityAt = Date.now();
let lastSearchMs = null;
let searchesSinceLaunch = 0;

// Network activity tracking for fast "same result / finished" detection
let pendingNet = 0;
let netDoneSeq = 0;
const netWaiters = new Set();
const trackedRequests = new WeakSet();

function notifyNet() {
  for (const fn of netWaiters) fn();
}

function isTrackedNetRequest(req) {
  const t = req.resourceType();
  return t === "xhr" || t === "fetch";
}

function attachNetworkTracker(p) {
  pendingNet = 0;
  p.on("request", (req) => {
    if (!isTrackedNetRequest(req)) return;
    trackedRequests.add(req);
    pendingNet++;
    notifyNet();
  });
  const onDone = (req) => {
    if (!trackedRequests.has(req)) return;
    trackedRequests.delete(req);
    pendingNet = Math.max(0, pendingNet - 1);
    netDoneSeq++;
    notifyNet();
  };
  p.on("requestfinished", onDone);
  p.on("requestfailed", onDone);
}

function safeEq(a, b) {
  const ab = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

async function launchBrowser() {
  if (browser) return browser;
  searchesSinceLaunch = 0;
  browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      "--disable-software-rasterizer",
      "--disable-features=site-per-process,TranslateUI,AudioServiceOutOfProcess",
      "--disable-component-update",
      "--disable-default-apps",
      "--disable-domain-reliability",
      "--disable-breakpad",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--no-first-run",
      "--js-flags=--max-old-space-size=128",
    ],
  });
  browser.on("disconnected", () => {
    browser = null;
    context = null;
    page = null;
    pendingNet = 0;
  });
  return browser;
}

async function newContext() {
  const b = await launchBrowser();
  const ctx = await b.newContext({ userAgent: USER_AGENT });
  await ctx.route("**/*", (route) => {
    if (BLOCKED_TYPES.has(route.request().resourceType())) return route.abort();
    return route.continue();
  });
  return ctx;
}

async function hasPasswordBox(p) {
  return (await p.locator('input[type="password"]:visible').count()) > 0;
}

async function login() {
  console.log("[login] Logging in...");
  if (context) await context.close().catch(() => {});
  context = await newContext();
  const p = await context.newPage();
  try {
    await p.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    const passField = p.locator('input[type="password"]:visible').first();
    await passField.waitFor({ state: "visible", timeout: 20000 });

    const userSelectors = [
      'input[name="username"]',
      'input[name="email"]',
      'input[name="login"]',
      'input[type="email"]',
      "input#username",
      "input#email",
      'input[placeholder*="sername" i]',
      'input[placeholder*="mail" i]',
      'input[type="text"]',
      "input:not([type])",
    ];
    let userField = null;
    for (const sel of userSelectors) {
      const el = p.locator(`${sel}:visible`).first();
      if ((await el.count()) > 0) {
        userField = el;
        break;
      }
    }
    if (!userField) throw new Error("Username field not found.");

    await userField.fill(USERNAME);
    await passField.fill(PASSWORD);

    const submitSelectors = [
      'button[type="submit"]',
      'button:has-text("Login")',
      'button:has-text("Log in")',
      'button:has-text("Sign in")',
      'input[type="submit"]',
      "button:visible",
    ];
    let submitted = false;
    for (const sel of submitSelectors) {
      const el = p.locator(`${sel}:visible`).first();
      if ((await el.count()) > 0) {
        await el.click();
        submitted = true;
        break;
      }
    }
    if (!submitted) await passField.press("Enter");

    await passField.waitFor({ state: "hidden", timeout: 15000 }).catch(() => {});
    if (await hasPasswordBox(p)) {
      throw new Error("Login failed. Check LAMIX_USERNAME / LAMIX_PASSWORD.");
    }
  } finally {
    await p.close().catch(() => {});
  }
  console.log("[login] OK");
}

function findInput(p) {
  return p
    .locator(
      'input[type="text"]:visible, input[type="search"]:visible, input[type="tel"]:visible, input:not([type]):visible'
    )
    .first();
}

async function openSearchPage() {
  if (!context) await login();
  const p = await context.newPage();
  attachNetworkTracker(p);
  await p.goto(`${BASE_URL}${CLI_SEARCH_PATH}`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
  if (await hasPasswordBox(p)) {
    await p.close().catch(() => {});
    await login();
    const p2 = await context.newPage();
    attachNetworkTracker(p2);
    await p2.goto(`${BASE_URL}${CLI_SEARCH_PATH}`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    if (await hasPasswordBox(p2)) {
      await p2.close().catch(() => {});
      throw new Error("SESSION_EXPIRED");
    }
    page = p2;
  } else {
    page = p;
  }
  await findInput(page).waitFor({ state: "visible", timeout: 15000 });
  hasSearchBtn = (await page.getByRole("button", { name: /search/i }).first().count()) > 0;
  lastActivityAt = Date.now();
}

async function ensurePage() {
  if (page && !page.isClosed()) return page;
  if (!starting) {
    starting = openSearchPage().finally(() => {
      starting = null;
    });
  }
  await starting;
  return page;
}

async function readTable(p) {
  return p.evaluate(() => {
    const tables = document.querySelectorAll("table");
    for (let i = 0; i < tables.length; i++) {
      const t = tables[i];
      const headRow = t.querySelector("thead") || t.rows[0];
      const headText = headRow ? headRow.textContent || "" : "";
      if (!/range/i.test(headText)) continue;
      const bodyRows = t.querySelectorAll("tbody tr");
      const list = bodyRows.length ? bodyRows : Array.prototype.slice.call(t.rows, 1);
      const rows = [];
      for (let j = 0; j < list.length; j++) {
        const cells = list[j].querySelectorAll("td");
        const range = cells[0] ? (cells[0].textContent || "").trim() : "";
        if (!range) continue;
        const lastSeen = cells[1] ? (cells[1].textContent || "").trim() : "";
        rows.push({ range, lastSeen });
      }
      return { rows };
    }
    return null;
  });
}

// Arms a MutationObserver directly inside Chromium BEFORE triggering the search
// so we avoid 60ms CDP polling and layout-thrashing body.innerText calls.
async function armObserver(p, { timeoutMs, settleMs }) {
  await p.evaluate(
    ({ timeoutMs, settleMs }) => {
      if (window.__cliObsCleanup) window.__cliObsCleanup();

      const extractTable = () => {
        const tables = document.querySelectorAll("table");
        for (let i = 0; i < tables.length; i++) {
          const t = tables[i];
          const headRow = t.querySelector("thead") || t.rows[0];
          const headText = headRow ? headRow.textContent || "" : "";
          if (!/range/i.test(headText)) continue;
          const bodyRows = t.querySelectorAll("tbody tr");
          const list = bodyRows.length ? bodyRows : Array.prototype.slice.call(t.rows, 1);
          const rows = [];
          for (let j = 0; j < list.length; j++) {
            const cells = list[j].querySelectorAll("td");
            const range = cells[0] ? (cells[0].textContent || "").trim() : "";
            if (!range) continue;
            const lastSeen = cells[1] ? (cells[1].textContent || "").trim() : "";
            rows.push({ range, lastSeen });
          }
          return { rows };
        }
        return null;
      };

      const sigOf = (tbl) => {
        if (!tbl) return "";
        const out = [];
        for (let i = 0; i < tbl.rows.length; i++) {
          out.push(tbl.rows[i].range + "\u0001" + tbl.rows[i].lastSeen);
        }
        return out.join("\u0002");
      };

      const hasVisiblePassword = () => {
        const els = document.querySelectorAll('input[type="password"]');
        for (let i = 0; i < els.length; i++) {
          if (els[i].offsetParent !== null) return true;
        }
        return false;
      };

      const NO_RESULTS_RE = /no (ranges|results|data|matches)/i;
      const beforeTbl = extractTable();
      const beforeSig = sigOf(beforeTbl);
      const beforeNoRes = NO_RESULTS_RE.test(document.body ? document.body.textContent || "" : "");

      let done = false;
      let settleTimer = null;
      let deadlineTimer = null;
      let obs = null;
      let resolveFn = null;

      const finish = (val) => {
        if (done) return;
        done = true;
        if (settleTimer) clearTimeout(settleTimer);
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (obs) obs.disconnect();
        delete window.__cliObsCleanup;
        delete window.__cliObsPromise;
        if (resolveFn) resolveFn(val);
      };

      const check = (mutated) => {
        if (done) return;
        if (hasVisiblePassword()) {
          finish({ expired: true });
          return;
        }
        const curTbl = extractTable();
        const curSig = sigOf(curTbl);
        const hasRows = curTbl !== null && curTbl.rows.length > 0;
        const rowsChanged = hasRows && curSig !== beforeSig;
        const hasNoRes =
          !curTbl || curTbl.rows.length === 0
            ? NO_RESULTS_RE.test(document.body ? document.body.textContent || "" : "")
            : false;
        const noResReady = hasNoRes && (!beforeNoRes || mutated);

        if (rowsChanged || noResReady) {
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            if (done) return;
            if (hasVisiblePassword()) {
              finish({ expired: true });
              return;
            }
            const finalTbl = extractTable();
            const finalHasRows = finalTbl !== null && finalTbl.rows.length > 0;
            const finalHasNoRes =
              !finalTbl || finalTbl.rows.length === 0
                ? NO_RESULTS_RE.test(document.body ? document.body.textContent || "" : "")
                : false;
            if (!finalHasRows && !finalHasNoRes) return;
            finish({ table: finalTbl || { rows: [] } });
          }, settleMs);
        }
      };

      obs = new MutationObserver(() => check(true));
      if (document.body) {
        obs.observe(document.body, { childList: true, subtree: true, characterData: true });
      }
      deadlineTimer = setTimeout(() => {
        finish({ timeout: true, table: extractTable() });
      }, timeoutMs);

      window.__cliObsCleanup = () => finish({ cancelled: true });
      window.__cliObsPromise = new Promise((resolve) => {
        resolveFn = resolve;
      });
    },
    { timeoutMs, settleMs }
  );
}

function waitForNetworkIdleAfterSearch(netSeqBefore, graceMs, signal) {
  return new Promise((resolve) => {
    let timer = null;
    let settled = false;

    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      netWaiters.delete(onNet);
      signal.removeEventListener("abort", cleanup);
    };

    const onNet = () => {
      if (settled) return;
      if (netDoneSeq > netSeqBefore && pendingNet === 0) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          cleanup();
          resolve(true);
        }, graceMs);
      } else if (pendingNet > 0 && timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    netWaiters.add(onNet);
    signal.addEventListener("abort", cleanup, { once: true });
    onNet();
  });
}

async function doSearch(cli) {
  const p = await ensurePage();
  if (/\/login\b/i.test(p.url())) throw new Error("SESSION_EXPIRED");

  // 1) Arm in-page MutationObserver BEFORE triggering search so no fast update is missed.
  await armObserver(p, { timeoutMs: SEARCH_TIMEOUT_MS, settleMs: SETTLE_MS });

  const netSeqBefore = netDoneSeq;
  const ac = new AbortController();

  try {
    // 2) Fill and submit without extra selector-probing round-trips.
    const input = findInput(p);
    await input.fill(cli);
    if (hasSearchBtn) {
      await p.getByRole("button", { name: /search/i }).first().click();
    } else {
      await input.press("Enter");
    }

    // 3) Race the instant DOM MutationObserver against a post-XHR idle grace timer
    //    (so searches returning the same rows as before don't wait the full timeout).
    const obsPromise = p
      .evaluate(() => (window.__cliObsPromise ? window.__cliObsPromise : { cancelled: true }))
      .then((res) => ({ kind: "obs", res }));

    const idlePromise = waitForNetworkIdleAfterSearch(netSeqBefore, SAME_TABLE_GRACE_MS, ac.signal).then(() => ({
      kind: "net_idle",
    }));

    const winner = await Promise.race([obsPromise, idlePromise]);
    ac.abort();

    if (winner.kind === "obs") {
      if (winner.res.expired) throw new Error("SESSION_EXPIRED");
      if (winner.res.table) return winner.res.table;
      throw new Error("Could not find a results table after searching.");
    }

    // Network finished and stayed idle for SAME_TABLE_GRACE_MS without DOM table change.
    await p.evaluate(() => window.__cliObsCleanup && window.__cliObsCleanup()).catch(() => {});
    if (/\/login\b/i.test(p.url()) || (await hasPasswordBox(p))) throw new Error("SESSION_EXPIRED");
    const finalTable = await readTable(p);
    if (finalTable) return finalTable;
    throw new Error("Could not find a results table after searching.");
  } catch (err) {
    ac.abort();
    await p.evaluate(() => window.__cliObsCleanup && window.__cliObsCleanup()).catch(() => {});
    throw err;
  }
}

async function resetAll() {
  if (page) await page.close().catch(() => {});
  if (context) await context.close().catch(() => {});
  page = null;
  context = null;
  hasSearchBtn = false;
  pendingNet = 0;
}

async function recycleBrowser() {
  console.log("[recycle] Restarting Chromium while idle to keep RAM low...");
  await resetAll();
  if (browser) {
    const old = browser;
    browser = null;
    await old.close().catch(() => {});
  }
  await ensurePage();
  console.log("[recycle] Ready");
}

async function searchCli(cli) {
  searchesSinceLaunch++;
  try {
    return await doSearch(cli);
  } catch (err) {
    // Any failure: rebuild the session once and retry.
    console.error("[search] retrying after:", err && err.message);
    await resetAll();
    return await doSearch(cli);
  }
}

// One search at a time on the warm page; extra requests wait in line.
function enqueue(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

const cache = new Map();
const inflight = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t >= CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  // Refresh insertion order (simple LRU)
  cache.delete(key);
  cache.set(key, hit);
  return hit.data;
}

function cacheSet(key, data) {
  if (CACHE_TTL_MS <= 0) return;
  cache.delete(key);
  cache.set(key, { t: Date.now(), data });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
}

async function cachedSearch(cli) {
  const key = cli.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return { data: hit, cached: true };
  if (inflight.has(key)) return inflight.get(key);

  const p = enqueue(async () => {
    activeSearches++;
    lastActivityAt = Date.now();
    try {
      const data = await searchCli(cli);
      cacheSet(key, data);
      return { data, cached: false };
    } finally {
      activeSearches--;
      lastActivityAt = Date.now();
    }
  }).finally(() => inflight.delete(key));

  inflight.set(key, p);
  return p;
}

app.get("/health", (req, res) =>
  res.json({
    ok: true,
    warm: !!(page && !page.isClosed()),
    busy: activeSearches > 0,
    lastSearchMs,
    searchesSinceLaunch,
  })
);

app.get("/cli-search", async (req, res) => {
  if (!API_SECRET || !safeEq(req.header("x-api-key"), API_SECRET)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const cli = String(req.query.cli || "").trim();
  if (!cli) return res.status(400).json({ error: "Missing required query parameter: cli" });

  const t0 = Date.now();
  try {
    const { data, cached } = await cachedSearch(cli);
    const ms = Date.now() - t0;
    if (!cached) lastSearchMs = ms;
    res.setHeader("x-response-time-ms", String(ms));
    res.setHeader("x-cache", cached ? "HIT" : "MISS");
    console.log(`[search] cli="${cli}" ${ms}ms ${cached ? "HIT" : "MISS"} rows=${(data.rows || []).length}`);
    res.json(data);
  } catch (err) {
    console.error("[cli-search]", err);
    res.status(502).json({ error: "Failed to fetch from Lamix.", detail: String((err && err.message) || err) });
  }
});

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Lamix proxy listening on port ${PORT}`);
  enqueue(async () => {
    try {
      await ensurePage();
      console.log("[warmup] ready");
    } catch (e) {
      console.error("[warmup] failed:", e && e.message);
    }
  });
});

// Keep TLS/HTTP connections warm between proxies.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

// Idle-only keepalive & memory recycle: never blocks an active search.
setInterval(() => {
  if (activeSearches > 0 || inflight.size > 0) return;

  const idleFor = Date.now() - lastActivityAt;
  const needRecycle = RECYCLE_AFTER > 0 && searchesSinceLaunch >= RECYCLE_AFTER && idleFor >= 30000;
  const needKeepalive = idleFor >= KEEPALIVE_MS;

  if (!needRecycle && !needKeepalive) return;

  enqueue(async () => {
    if (activeSearches > 0 || inflight.size > 0) return;
    if (needRecycle) {
      try {
        await recycleBrowser();
      } catch (e) {
        console.error("[recycle] failed:", e && e.message);
      }
      return;
    }
    try {
      const p = await ensurePage();
      try {
        await p.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      } catch (e) {
        console.error("[keepalive] reload failed, retrying once:", e && e.message);
        await p.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      }
      if (/\/login\b/i.test(p.url()) || (await hasPasswordBox(p))) throw new Error("SESSION_EXPIRED");
      hasSearchBtn = (await p.getByRole("button", { name: /search/i }).first().count()) > 0;
      lastActivityAt = Date.now();
    } catch (e) {
      console.error("[keepalive] resetting:", e && e.message);
      if (e && e.message === "SESSION_EXPIRED") {
        await resetAll();
      } else {
        if (page) await page.close().catch(() => {});
        page = null;
      }
      try {
        await ensurePage();
        console.log("[keepalive] re-warmed");
      } catch (e2) {
        console.error("[keepalive] re-warm failed:", e2 && e2.message);
      }
    }
  });
}, 60000);