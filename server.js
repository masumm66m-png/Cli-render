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
const NAV_TIMEOUT_MS = Number(process.env.NAV_TIMEOUT_MS || 60000); // page loads on a slow panel can exceed 30s

if (!USERNAME || !PASSWORD) console.error("[startup] Missing LAMIX_USERNAME or LAMIX_PASSWORD.");
if (!API_SECRET) console.error("[startup] Missing API_SECRET. Requests will be rejected.");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

let browser = null;
let context = null;
let page = null; // the one warm CLI search page, reused for every search
let starting = null;
let queue = Promise.resolve(); // one search at a time on the warm page

async function launchBrowser() {
  if (browser) return browser;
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
      "--no-first-run",
      "--js-flags=--max-old-space-size=128",
    ],
  });
  browser.on("disconnected", () => {
    browser = null;
    context = null;
    page = null;
  });
  return browser;
}

async function newContext() {
  const b = await launchBrowser();
  const ctx = await b.newContext({ userAgent: USER_AGENT });
  await ctx.route("**/*", (route) => {
    const t = route.request().resourceType();
    if (t === "image" || t === "font" || t === "media") return route.abort();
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

// Opens the CLI search page once and keeps it open. Later searches only
// type and click, so there is no page load cost per request.
async function openSearchPage() {
  if (!context) await login();
  page = await context.newPage();
  await page.goto(`${BASE_URL}${CLI_SEARCH_PATH}`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
  if (await hasPasswordBox(page)) {
    await page.close().catch(() => {});
    page = null;
    await login();
    page = await context.newPage();
    await page.goto(`${BASE_URL}${CLI_SEARCH_PATH}`, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    if (await hasPasswordBox(page)) throw new Error("SESSION_EXPIRED");
  }
  await findInput(page).waitFor({ state: "visible", timeout: 15000 });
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
    const tables = Array.from(document.querySelectorAll("table"));
    for (const t of tables) {
      const headRow = t.querySelector("thead") || t.rows[0];
      const headText = headRow ? headRow.innerText : "";
      if (!/range/i.test(headText)) continue;
      const bodyRows = t.querySelectorAll("tbody tr").length
        ? Array.from(t.querySelectorAll("tbody tr"))
        : Array.from(t.rows).slice(1);
      return {
        rows: bodyRows
          .map((r) => {
            const cells = r.querySelectorAll("td");
            return {
              range: cells[0] ? cells[0].innerText.trim() : "",
              lastSeen: cells[1] ? cells[1].innerText.trim() : "",
            };
          })
          .filter((r) => r.range),
      };
    }
    return null;
  });
}

async function doSearch(cli) {
  const p = await ensurePage();

  if (await hasPasswordBox(p)) throw new Error("SESSION_EXPIRED");

  // Remember the old table so we can tell when a NEW one has arrived.
  const before = JSON.stringify(await readTable(p).catch(() => null));

  const input = findInput(p);
  await input.fill(cli);

  const btn = p.getByRole("button", { name: /search/i }).first();
  if ((await btn.count()) > 0) await btn.click();
  else await input.press("Enter");

  // Poll for the result instead of sleeping a fixed time.
  const deadline = Date.now() + 20000;
  let lastSeenJson = before;
  let stableSince = 0;
  while (Date.now() < deadline) {
    if (await hasPasswordBox(p)) throw new Error("SESSION_EXPIRED");
    const now = await readTable(p).catch(() => null);
    const nowJson = JSON.stringify(now);
    const text = await p.evaluate(() => document.body.innerText || "").catch(() => "");
    const noResults = /no (ranges|results|data|matches)/i.test(text);
    if ((now && nowJson !== before) || noResults) {
      // wait for the table to stop changing for a moment
      if (nowJson === lastSeenJson) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince > 120) return now || { rows: [] };
      } else {
        stableSince = 0;
        lastSeenJson = nowJson;
      }
    }
    await p.waitForTimeout(60);
  }
  // Same result as before is valid too (same sender searched twice).
  const finalTable = await readTable(p).catch(() => null);
  if (finalTable) return finalTable;
  throw new Error("Could not find a results table after searching.");
}

async function resetAll() {
  if (page) await page.close().catch(() => {});
  if (context) await context.close().catch(() => {});
  page = null;
  context = null;
}

async function searchCli(cli) {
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

async function cachedSearch(cli) {
  const hit = cache.get(cli);
  if (hit && Date.now() - hit.t < CACHE_TTL_MS) return hit.data;
  if (inflight.has(cli)) return inflight.get(cli);
  const p = enqueue(() => searchCli(cli))
    .then((data) => {
      if (CACHE_TTL_MS > 0) {
        cache.set(cli, { t: Date.now(), data });
        if (cache.size > 500) cache.delete(cache.keys().next().value);
      }
      return data;
    })
    .finally(() => inflight.delete(cli));
  inflight.set(cli, p);
  return p;
}

app.get("/health", (req, res) => res.json({ ok: true, warm: !!(page && !page.isClosed()) }));

app.get("/cli-search", async (req, res) => {
  if (API_SECRET && req.header("x-api-key") !== API_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const cli = String(req.query.cli || "").trim();
  if (!cli) return res.status(400).json({ error: "Missing required query parameter: cli" });
  try {
    res.json(await cachedSearch(cli));
  } catch (err) {
    console.error("[cli-search]", err);
    res.status(502).json({ error: "Failed to fetch from Lamix.", detail: String((err && err.message) || err) });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Lamix proxy listening on port ${PORT}`);
  // Warm up in the background so the first real request is fast.
  enqueue(async () => {
    try {
      await ensurePage();
      console.log("[warmup] ready");
    } catch (e) {
      console.error("[warmup] failed:", e && e.message);
    }
  });
});

// Keep the session cookie fresh and the page alive.
setInterval(() => {
  enqueue(async () => {
    try {
      const p = await ensurePage();
      try {
        await p.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      } catch (e) {
        console.error("[keepalive] reload failed, retrying once:", e && e.message);
        await p.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      }
      if (await hasPasswordBox(p)) throw new Error("SESSION_EXPIRED");
    } catch (e) {
      console.error("[keepalive] resetting:", e && e.message);
      if (e && e.message === "SESSION_EXPIRED") {
        await resetAll();
      } else {
        // The panel was only slow: drop the page but keep the logged-in session.
        if (page) await page.close().catch(() => {});
        page = null;
      }
      // Warm up again now so the next real search does not pay for it.
      try {
        await ensurePage();
        console.log("[keepalive] re-warmed");
      } catch (e2) {
        console.error("[keepalive] re-warm failed:", e2 && e2.message);
      }
    }
  });
}, KEEPALIVE_MS);
