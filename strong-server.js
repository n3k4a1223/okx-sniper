// Strong-coin bot for Solana: trades established, strong, volatile coins (no brand-new coins).
//  - Scanner:  Jupiter token lists → keeps only strong coins (see strong.js: age, liquidity, market cap, safety, 24h up).
//  - History:  on adding a coin, the last hour of 1-minute prices is loaded (GeckoTerminal), so it can trade right away.
//  - Strategy: buy a 2% dip inside an uptrend once it turns up; sell at a quick profit (strong.js).
//  - Paper trading by default (USD); LIVE with USDC through Jupiter (see .env.example).
// The main bot (server.js) is the pump.fun new-token sniper; this strong-coin bot is optional.
// Run: node strong-server.js   then open http://localhost:3000

const http = require("http");
const fs = require("fs");
const path = require("path");
const sol = require("./solana");
const { STRONG_DEFAULTS, strongEntry, strongExit, strongFilter } = require("./strong");
const { HOST, DATA_DIR, handleHttpSecurity } = require("./auth");

const PORT = process.env.PORT || 3000;
const STATE_FILE = path.join(DATA_DIR, "strong.json");
const JUP = "https://lite-api.jup.ag";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SKIP = new Set([USDC, "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", sol.SOL_MINT]);

const DEFAULT_SETTINGS = {
  ...STRONG_DEFAULTS,
  scanMinutes: 5, pollSeconds: 5,
  maxPositions: 3, startBalance: 1000, // paper USD; each paper trade = startBalance / maxPositions
  maxTradeUsd: 10, slippageBps: 100, maxSellLossPct: 3, // LIVE
};

function freshState(settings = DEFAULT_SETTINGS) {
  return { settings: { ...settings }, running: false, liveMode: false, usd: settings.startBalance, watch: {}, trades: [], scan: null, wallet: null, lastError: null };
}
let state = freshState();
try {
  if (fs.existsSync(STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    state = { ...freshState(), ...saved, settings: { ...DEFAULT_SETTINGS, ...saved.settings } };
  }
} catch (e) { console.error("Could not load saved state:", e.message); }
state.liveMode = false; // live always starts OFF
function save() { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(state)); }

// ---------------- HTTP helpers (Jupiter's free API is rate limited: throttle + back off) ----------------
let jupNext = 0, jupBlockedUntil = 0, jupBackoff = 0;
const jupBlocked = () => Date.now() < jupBlockedUntil;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  const isJup = url.startsWith(JUP);
  if (isJup) {
    if (jupBlocked()) { const e = new Error("Jupiter rate limited"); e.rateLimited = true; throw e; }
    const wait = jupNext - Date.now();
    jupNext = Math.max(Date.now(), jupNext) + 1100;
    if (wait > 0) await sleep(wait);
  }
  const res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (res.status === 429 && isJup) {
    jupBackoff = Math.min(jupBackoff ? jupBackoff * 2 : 10000, 120000);
    jupBlockedUntil = Date.now() + jupBackoff;
    const e = new Error("Jupiter rate limited"); e.rateLimited = true; throw e;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url.split("?")[0]}`);
  if (isJup) jupBackoff = Math.max(0, jupBackoff / 2 - 1000);
  return res.json();
}

// ---------------- scanner ----------------
async function scan() {
  if (jupBlocked()) return;
  const s = state.settings, all = new Map();
  for (const src of ["toptrending/1h", "toptraded/1h", "toptrending/24h", "toporganicscore/24h"]) {
    try { for (const t of await getJson(`${JUP}/tokens/v2/${src}?limit=100`)) all.set(t.id, t); }
    catch (e) { if (e.rateLimited) break; }
  }
  if (!all.size) return;
  const rejected = {}, passed = [];
  for (const t of all.values()) {
    const why = SKIP.has(t.id) ? "SOL/stablecoin" : strongFilter(t, s);
    if (why) rejected[why] = (rejected[why] || 0) + 1; else passed.push(t);
  }
  const vol = (t) => (t.stats1h ? (t.stats1h.buyVolume || 0) + (t.stats1h.sellVolume || 0) : 0);
  passed.sort((a, b) => vol(b) - vol(a));
  const next = {};
  for (const [m, c] of Object.entries(state.watch)) if (c.position) next[m] = c;
  for (const t of passed) {
    if (Object.keys(next).length >= s.maxWatch) break;
    if (!next[t.id]) next[t.id] = state.watch[t.id] || { mint: t.id, prices: [], added: Date.now() };
  }
  for (const [m, c] of Object.entries(next)) {
    const t = all.get(m);
    if (t) Object.assign(c, {
      symbol: t.symbol, name: t.name, icon: t.icon, liquidity: t.liquidity, mcap: t.mcap, holders: t.holderCount,
      created: (t.firstPool && t.firstPool.createdAt) || t.createdAt,
      change1h: t.stats1h ? t.stats1h.priceChange : null, change24h: t.stats24h ? t.stats24h.priceChange : null,
    });
    c.passing = passed.some((p) => p.id === m);
  }
  state.watch = next;
  state.scan = { t: Date.now(), seen: all.size, passed: passed.length, rejected };
  backfillAll();
}

// Load the last ~hour of 1-minute closes for new coins so the strategy does not need to wait.
let backfilling = false;
async function backfillAll() {
  if (backfilling) return;
  backfilling = true;
  try {
    for (const c of Object.values(state.watch)) {
      if (c.backfilled) continue;
      try {
        const pairs = await getJson(`https://api.dexscreener.com/tokens/v1/solana/${c.mint}`);
        const pair = (pairs || []).filter((p) => p.chainId === "solana").sort((a, b) => ((b.liquidity || {}).usd || 0) - ((a.liquidity || {}).usd || 0))[0];
        if (pair) {
          await sleep(2200);
          const g = await getJson(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pair.pairAddress}/ohlcv/minute?aggregate=1&limit=${state.settings.trendMin + 20}&currency=usd`);
          const hist = ((g.data && g.data.attributes && g.data.attributes.ohlcv_list) || []).reverse().map(([t, , , , cl]) => ({ t: t * 1000, p: cl }));
          const first = c.prices.length ? c.prices[0].t : Infinity;
          c.prices = [...hist.filter((x) => x.t < first), ...c.prices];
        }
        c.backfilled = true;
      } catch (e) { /* try again next scan */ }
      await sleep(2200);
    }
  } finally { backfilling = false; }
}

setInterval(() => { if (Object.values(state.watch).some((c) => !c.backfilled)) backfillAll(); }, 60000); // retry failed loads

// ---------------- prices (Jupiter, DexScreener while Jupiter is rate limited) ----------------
async function dexPrices(mints) {
  const out = {}, best = {};
  for (let i = 0; i < mints.length; i += 30) {
    for (const p of await getJson(`https://api.dexscreener.com/tokens/v1/solana/${mints.slice(i, i + 30).join(",")}`) || []) {
      const m = p.baseToken && p.baseToken.address, liq = (p.liquidity && p.liquidity.usd) || 0;
      if (m && p.priceUsd && mints.includes(m) && (best[m] === undefined || liq > best[m])) { best[m] = liq; out[m] = parseFloat(p.priceUsd); }
    }
  }
  return out;
}

async function updatePrices() {
  const mints = Object.keys(state.watch);
  if (!mints.length) return;
  let prices = {};
  try {
    const d = await getJson(`${JUP}/price/v3?ids=${mints.join(",")}`);
    for (const m of mints) if (d[m] && d[m].usdPrice) prices[m] = d[m].usdPrice;
    state.priceSource = "Jupiter";
  } catch (e) {
    if (!e.rateLimited) throw e;
    prices = await dexPrices(mints); state.priceSource = "DexScreener";
  }
  const now = Date.now(), keep = (state.settings.trendMin + 20) * 60000;
  for (const m of mints) {
    const c = state.watch[m];
    if (!prices[m]) continue;
    c.price = prices[m];
    c.prices.push({ t: now, p: c.price });
    while (c.prices.length && c.prices[0].t < now - keep) c.prices.shift();
  }
}

// ---------------- trading ----------------
const openPositions = () => Object.values(state.watch).filter((c) => c.position);
function log(c, side, price, usd, pnl, reason, live, sig) {
  state.trades.unshift({ t: Date.now(), mint: c.mint, symbol: c.symbol, side, price, usd, pnl, reason, live: !!live, sig });
  state.trades = state.trades.slice(0, 500);
}

async function buy(c, reason) {
  const s = state.settings, fee = s.feePct / 100;
  if (openPositions().length >= s.maxPositions) return;
  if (!state.liveMode) {
    const spend = Math.min(state.usd, s.startBalance / s.maxPositions);
    if (spend < 1) return;
    state.usd -= spend;
    c.position = { amount: (spend * (1 - fee)) / c.price, entry: c.price * (1 + fee), cost: spend, t: Date.now(), live: false };
    log(c, "BUY", c.price, spend, null, reason, false);
  } else {
    const bal = await sol.balances(c.mint, USDC);
    const usd = Math.min(s.maxTradeUsd, bal.quote);
    if (usd < 1) throw new Error(`USDC بەس نییە (${bal.quote.toFixed(2)})`);
    const loss = await sol.roundTripLossPct(c.mint, USDC, usd, s.slippageBps);
    if (loss > s.maxSellLossPct) { c.blocked = `Round-trip ${loss.toFixed(1)}%`; return; }
    const r = await sol.buy(c.mint, USDC, usd, s.slippageBps);
    c.position = { amount: r.outAmount, entry: r.inAmount / r.outAmount, cost: r.inAmount, t: Date.now(), live: true };
    log(c, "BUY", c.position.entry, r.inAmount, null, reason, true, r.signature);
  }
}

async function sell(c, reason) {
  const s = state.settings, p = c.position;
  if (!p.live) {
    const got = p.amount * c.price * (1 - s.feePct / 100);
    state.usd += got;
    log(c, "SELL", c.price, got, got - p.cost, reason, false);
  } else {
    if (!sol.available()) throw new Error("جزدان ئامادە نییە");
    const r = await sol.sell(c.mint, USDC, p.amount, s.slippageBps);
    log(c, "SELL", r.outAmount / r.inAmount, r.outAmount, r.outAmount - p.cost * (r.inAmount / p.amount), reason, true, r.signature);
  }
  c.position = null;
  c.cooldown = Date.now() + 5 * 60000;
}

async function tick() {
  try {
    await updatePrices();
    state.lastError = null;
    const now = Date.now();
    for (const c of Object.values(state.watch)) {
      if (!c.price || c.prices.length < 2) continue;
      if (c.position) {
        if (c.position.live !== state.liveMode) continue;
        const why = strongExit(c.prices, c.position, state.settings, now);
        if (why && state.running) await sell(c, why).catch((e) => { state.lastError = `${c.symbol}: ${e.message}`; });
      } else {
        c.signal = strongEntry(c.prices, state.settings, now);
        if (c.signal.reason && state.running && c.passing !== false && !c.blocked && now > (c.cooldown || 0))
          await buy(c, c.signal.reason).catch((e) => { c.cooldown = now + 60000; state.lastError = `${c.symbol}: ${e.message}`; });
      }
    }
    if (sol.available() && now - (state.walletAt || 0) > 20000) {
      state.walletAt = now;
      const b = await sol.balances(sol.SOL_MINT, USDC);
      state.wallet = { usdc: b.quote, sol: b.sol };
    }
  } catch (e) { state.lastError = e.message; }
  save();
  setTimeout(tick, Math.max(2, state.settings.pollSeconds) * 1000);
}

async function scanLoop() {
  try { await scan(); } catch (e) { state.lastError = "Scanner: " + e.message; }
  setTimeout(scanLoop, Math.max(1, state.settings.scanMinutes) * 60000);
}

// ---------------- http ----------------
function json(res, code, body) { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); }
function readBody(req) {
  return new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); } }); });
}
function liveProblem() { const i = sol.info(); return i.available ? null : i.setupError || "جزدان ئامادە نییە"; }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost"), p = url.pathname;
  if (await handleHttpSecurity(req, res, p, readBody, json)) return;
  if (p === "/api/state" && req.method === "GET") {
    const held = openPositions().filter((c) => !c.position.live).reduce((a, c) => a + c.position.amount * (c.price || c.position.entry), 0);
    return json(res, 200, { ...state, equity: state.usd + held, jupWaitSec: jupBlocked() ? Math.ceil((jupBlockedUntil - Date.now()) / 1000) : 0, liveInfo: { ...sol.info(), problem: liveProblem() } });
  }
  if (p === "/api/start" && req.method === "POST") { state.running = true; save(); return json(res, 200, { ok: true }); }
  if (p === "/api/stop" && req.method === "POST") { state.running = false; save(); return json(res, 200, { ok: true }); }
  if (p === "/api/scan" && req.method === "POST") { await scan().catch(() => {}); return json(res, 200, { ok: true }); }
  if (p === "/api/reset" && req.method === "POST") {
    if (openPositions().some((c) => c.position.live)) return json(res, 400, { error: "پۆزیشنی ڕاستەقینەت هەیە — سەرەتا بیفرۆشە" });
    const watch = state.watch; for (const c of Object.values(watch)) c.position = null;
    state = freshState(state.settings); state.watch = watch; save(); return json(res, 200, { ok: true });
  }
  if (p === "/api/sell" && req.method === "POST") {
    const body = await readBody(req), c = state.watch[body.mint];
    if (!c || !c.position) return json(res, 400, { error: "پۆزیشن نییە" });
    try { await sell(c, "Manual sell"); save(); return json(res, 200, { ok: true }); } catch (e) { return json(res, 500, { error: e.message }); }
  }
  if (p === "/api/live" && req.method === "POST") {
    const body = await readBody(req);
    if (body.on) { const pr = liveProblem(); if (pr) return json(res, 400, { error: pr }); }
    state.liveMode = !!body.on; save(); return json(res, 200, { ok: true });
  }
  if (p === "/api/settings" && req.method === "POST") {
    const body = await readBody(req);
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (body[k] !== undefined && body[k] !== "") state.settings[k] = Number(body[k]);
    save(); return json(res, 200, { ok: true });
  }
  const file = p === "/" ? "strong.html" : p.replace(/^\/+/, "");
  const full = path.join(__dirname, "public", path.normalize(file));
  if (!full.startsWith(path.join(__dirname, "public"))) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
    res.writeHead(200, { "Content-Type": types[path.extname(full)] || "application/octet-stream" }); res.end(buf);
  });
});

sol.init().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`Strong-coin bot: http://${HOST}:${PORT}`);
    console.log(sol.available() ? `Live wallet: ${sol.info().address}` : `Live trading off: ${sol.info().setupError}`);
    scanLoop(); tick();
  });
});
