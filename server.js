// pump.fun new-token sniper for Solana (the same brand-new coins GMGN shows in "New").
//  - Feed:   PumpPortal websocket → every new pump.fun token about a second after creation (free, no key).
//  - Price:  read straight from each token's pump.fun bonding curve via Solana RPC (batched, every ~1.5s).
//  - Stats:  dev buy %, SOL flowing in, market cap, momentum; plus GMGN stats (honeypot, rug ratio, …) if GMGN_API_KEY is set.
//  - Entry:  momentum — the coin is young, the dev holds little, SOL is flowing in and price is rising.
//  - Exit:   take profit, trailing stop, stop loss, max hold time, or migration off the curve.
//  - Paper trading by default (in SOL). LIVE through PumpPortal's local-transaction API, signed with your own key.
// Run: node server.js   then open http://localhost:3000

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
if (!process.env.VERCEL && !process.env.BLOB_READ_WRITE_TOKEN && fs.existsSync(path.join(__dirname, ".env.local"))) {
  for (const line of fs.readFileSync(path.join(__dirname, ".env.local"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*BLOB_READ_WRITE_TOKEN\s*=\s*(.*)\s*$/);
    if (m) process.env.BLOB_READ_WRITE_TOKEN = m[1].replace(/^["']|["']$/g, "");
  }
}
const unwrapMod = (m) => (m && typeof m === "object" && m.default && Object.keys(m).length === 1 ? m.default : m);
const sol = unwrapMod(require("./solana"));
const gmgn = unwrapMod(require("./gmgn"));
const { HOST, DATA_DIR, handleHttpSecurity } = unwrapMod(require("./auth"));

const PORT = process.env.PORT || 3000;
const STATE_FILE = path.join(DATA_DIR, "sniper.json");
const TOTAL_SUPPLY = 1e9; // pump.fun tokens: 1,000,000,000 supply

const DEFAULT_SETTINGS = {
  // entry
  instantBuy: 0,          // 1 = buy the moment a token is created (only the dev-% filter) — fastest, most dangerous
  waitFirstBuyer: 0,      // with instantBuy: don't buy at creation, wait until someone other than the dev buys
  firstBuyerMinSol: 0.2,  // …a real buy of at least this much SOL (dust buys from bots don't count)
  firstBuyerMaxSec: 15,   // …within this many seconds of creation; after that the normal momentum rules decide
  firstBuyerMaxRisePct: 30, // …and the price may not already be up more than this (too late, we'd be their exit)
  minEntryAgeSec: 10,     // never buy in the first seconds on a single buy (the "LEVY" trade)
  maxEntryAgeSec: 90,     // only buy within this many seconds of creation
  minBuyWaves: 4,         // SOL must have come in on at least this many separate price reads (= many buyers, not one)
  minRise10sPct: 3,       // and price must still be rising: up at least this % over the last 10 seconds
  maxDevBuyPct: 8,        // skip if the creator bought more than this % of supply
  minDevBuyPct: 1,      // skip if the creator bought (almost) nothing — in our trades these mostly got no buyers (data: dev <1% → most one-tick dumps; dev ≥1% → most of the profit)
  minInflowSol: 3,        // SOL other traders have put into the curve since creation
  minRisePct: 15,         // market cap must be up at least this % from creation
  maxRisePct: 300,        // …but not already this far up (too late)
  maxDropFromPeakPct: 12, // skip if it already fell this much from its peak
  minMcapSol: 30, maxMcapSol: 150,
  skipDuplicateNames: 1,  // skip copy-cat names seen in the last 30 min
  maxRugRatio: 0.3,       // GMGN only: skip if rug_ratio is above this
  maxOneHolderPct: 6,     // skip if any single wallet (not the curve) holds more than this % — it can dump on you
  maxTop10HolderPct: 25,  // skip if the 10 biggest wallets (not the curve) hold more than this %
  // exit
  takeProfitPct: 60,
  trailStartPct: 8,       // once up this much, a trailing stop is armed… (quick 1-tick spikes on new coins rarely reach +12%)
  trailPct: 4,            // …that sells after a fall of this % from the peak
  profitStallSec: 3,      // in profit (≥ +lockProfitPct) and no new high for this long → take the profit (pumps on new coins last only seconds)
  lockProfitPct: 8,
  stopLossPct: 20,
  maxHoldSec: 180,        // sell anyway after this long
  stallSec: 30,           // no new high for this long and gain under +5% → sell (no slow bleeding)
  deadSec: 20,            // after buying, if no new SOL comes in within this many seconds → sell (dead coin). The fee is already paid, so waiting while the price is flat costs nothing extra and gives late buyers a chance
  floorStartPct: 15,      // once a position has been up this much…
  floorPct: 3,            // …sell before it falls under this gain (never let a winner turn into a loser)
  skipSerialDevs: 1,      // skip a creator who already launched a coin in the last 30 min (spam/rug bots)
  // money
  tradeSol: 0.1,          // SOL per buy (paper and live)
  maxPositions: 3,
  startSol: 5,            // paper balance
  feePct: 2,              // paper: pump.fun fee + PumpPortal 0.5% + slippage, per side
  maxFeePct: 2,           // live: never buy if the fee on one side (buy or sell) would be above this %
  slippagePct: 15,        // LIVE
  priorityFeeSol: 0.0005, // LIVE
  pollMs: 1500,
  fastPollMs: 400,        // open positions are checked this often (exits react faster)
};

function freshState(settings = DEFAULT_SETTINGS) {
  return {
    settings: { ...settings }, running: false, liveMode: false,
    sol: settings.startSol, trades: [], stats: { seen: 0, bought: 0, rejected: {}, since: Date.now() },
    wallet: null, solUsd: null, lastError: null,
  };
}
let state = freshState();
function applySaved(saved) {
  state = { ...freshState(), ...saved, settings: { ...DEFAULT_SETTINGS, ...saved.settings } };
  state.liveMode = false; // live always starts OFF
  state.lastError = null;  // don't show an old error after a restart
  for (const tr of state.trades) { if (tr.sol == null || isNaN(tr.sol)) tr.sol = 0; if (tr.side === "SELL" && (tr.pnl == null || isNaN(tr.pnl))) tr.pnl = 0; }
  if (state.sol == null || isNaN(state.sol)) { // rebuild the paper balance from the paper trades
    state.sol = state.trades.filter((tr) => !tr.live).reduce((b, tr) => b + (tr.side === "BUY" ? -tr.sol : tr.sol), state.settings.startSol);
  }
}
try {
  if (fs.existsSync(STATE_FILE)) applySaved(JSON.parse(fs.readFileSync(STATE_FILE, "utf8")));
} catch (e) { console.error("Could not load saved state:", e.message); }
state.liveMode = false;
state.lastError = null;

const tokens = new Map(); // mint -> token (in memory; open positions are saved to disk)

// ---- chart archive: every coin the bot traded keeps its chart (also after it leaves memory) ----
const CHART_FILE = path.join(DATA_DIR, "charts.json");
const AFTER_SALE_MS = 120000; // keep reading a coin's price this long after selling, to show what happened next
let charts = new Map(), chartsDirty = false, chartsSavedAt = 0;
try { charts = new Map(JSON.parse(fs.readFileSync(CHART_FILE, "utf8"))); } catch { /* none yet */ }
function thin(hist, max = 300) {
  if (hist.length <= max) return hist;
  const step = hist.length / max, out = [];
  for (let i = 0; i < max; i++) out.push(hist[Math.floor(i * step)]);
  out[out.length - 1] = hist[hist.length - 1];
  return out;
}
function archive(t) {
  charts.delete(t.mint); // re-insert = most recent last
  charts.set(t.mint, {
    mint: t.mint, symbol: t.symbol, name: t.name, dev: t.dev, devPct: t.devPct, devSol: t.devSol, created: t.created,
    startMcap: t.startMcap, mcap: t.mcap, peak: t.peak, inflow: t.inflow, status: t.status, hist: thin(t.hist),
  });
  while (charts.size > 200) charts.delete(charts.keys().next().value);
  chartsDirty = true;
}
function saveCharts(force) {
  if (!chartsDirty || (!force && Date.now() - chartsSavedAt < 4000)) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CHART_FILE, JSON.stringify([...charts]));
  chartsDirty = false; chartsSavedAt = Date.now();
}
for (const t of state.positions || []) tokens.set(t.mint, t);
let recentNames = new Map(state.recentNames || []), recentDevs = new Map(state.recentDevs || []);

// ---- Shared Vercel Blob sync: keeps localhost and Vercel on the exact same data ----
const USE_BLOB = !!(process.env.VERCEL || process.env.BLOB_READ_WRITE_TOKEN);
const INSTANCE_ID = crypto.randomBytes(6).toString("hex");
let blobLib = null, lastBlobSyncAt = 0, remoteActiveUntil = 0;
const blob = () => (blobLib ||= require("@vercel/blob"));
async function blobRead(name) {
  const r = await blob().get(name, { access: "private", useCache: false });
  if (!r || r.statusCode !== 200 || !r.stream) return null;
  return JSON.parse(await new Response(r.stream).text());
}
async function blobWrite(name, data) {
  await blob().put(name, JSON.stringify(data), { access: "private", allowOverwrite: true, addRandomSuffix: false, contentType: "application/json" });
}
function applyBlobSnapshot(saved, ch) {
  if (saved) {
    const curSolUsd = state.solUsd, curWallet = state.wallet;
    applySaved(saved);
    if (!state.solUsd && curSolUsd) state.solUsd = curSolUsd;
    if (!state.wallet && curWallet) state.wallet = curWallet;
    tokens.clear();
    for (const t of state.positions || []) tokens.set(t.mint, t);
    recentNames = new Map(state.recentNames || []); recentDevs = new Map(state.recentDevs || []);
  }
  if (ch) charts = new Map(ch);
  lastBlobSig = blobSig();
  lastSeenSaved = state.stats.seen || 0;
}
async function loadFromBlob() {
  try {
    const [saved, ch] = await Promise.all([blobRead("sniper.json"), blobRead("charts.json")]);
    applyBlobSnapshot(saved, ch);
    lastBlobSyncAt = Date.now();
  } catch (e) { console.error("Blob load failed:", e.message); }
}
async function syncFromBlobIfRemoteActive() {
  if (!USE_BLOB || Date.now() - lastBlobSyncAt < 8000) return Date.now() < remoteActiveUntil;
  lastBlobSyncAt = Date.now();
  try {
    const saved = await blobRead("sniper.json");
    if (saved && saved.writer && saved.writer !== INSTANCE_ID && Date.now() - (saved.updatedAt || 0) < 35000) {
      remoteActiveUntil = Date.now() + 15000;
      const needCharts = saved.trades && state.trades && (saved.trades.length !== state.trades.length || (saved.trades[0] && saved.trades[0].t) !== (state.trades[0] && state.trades[0].t));
      const ch = needCharts ? await blobRead("charts.json") : null;
      applyBlobSnapshot(saved, ch);
      return true;
    }
    remoteActiveUntil = 0;
  } catch (e) { console.error("Blob sync check failed:", e.message); }
  return false;
}
// only upload when something that matters changed (or every 20s while actively seeing new coins)
let lastBlobSig = null, lastSeenSaved = 0, blobSavedAt = 0, blobSaving = null;
function blobSig() {
  return JSON.stringify([state.trades.length, state.trades[0] && state.trades[0].t, state.sol, state.running, state.settings,
    [...tokens.values()].filter((t) => t.position).map((t) => t.mint)]);
}
function blobSave(force) {
  if (!USE_BLOB || blobSaving) return blobSaving;
  const sig = blobSig(), now = Date.now();
  const changed = sig !== lastBlobSig;
  const seenMoved = (state.stats.seen || 0) !== lastSeenSaved && now - blobSavedAt >= 20000;
  const hasOpen = [...tokens.values()].some((t) => t.position);
  if (!force && !changed && !seenMoved && !(hasOpen && now - blobSavedAt > 120000)) return null;
  if (!force && changed && !seenMoved && now - blobSavedAt < 3000) return null;
  lastBlobSig = sig; lastSeenSaved = state.stats.seen || 0; blobSavedAt = now;
  state.updatedAt = now; state.writer = INSTANCE_ID;
  blobSaving = Promise.all([blobWrite("sniper.json", state), blobWrite("charts.json", [...charts])])
    .catch((e) => { console.error("Blob save failed:", e.message); lastBlobSig = null; })
    .finally(() => { blobSaving = null; });
  return blobSaving;
}

function persist() { const p = save(); return USE_BLOB ? blobSave(true) || p : p; }
function save() {
  state.positions = [...tokens.values()].filter((t) => t.position);
  const cut = Date.now() - 30 * 60000; // keep the last 30 min of names / creators so a restart does not forget them
  for (const m of [recentNames, recentDevs]) for (const [k, v] of m) if (v < cut) m.delete(k);
  state.recentNames = [...recentNames]; state.recentDevs = [...recentDevs];
  for (const t of tokens.values()) if (t.position || (t.soldAt && Date.now() - t.soldAt < AFTER_SALE_MS + 10000)) archive(t);
  if (!process.env.VERCEL) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
    saveCharts();
  }
  if (USE_BLOB) return blobSave();
}
if (!process.env.VERCEL) setInterval(save, 5000);

function reject(t, why) {
  if (t.status === "rejected") return null;
  t.status = "rejected"; t.why = why;
  state.stats.rejected[why.split(" (")[0]] = (state.stats.rejected[why.split(" (")[0]] || 0) + 1;
  return null;
}

// ---------------- feed: PumpPortal websocket (one connection, as PumpPortal asks) ----------------
let wsStatus = "connecting", wsBackoff = 1000, activeWs = null;
function connectFeed() {
  if (activeWs && (activeWs.readyState === 0 || activeWs.readyState === 1)) return;
  const ws = new WebSocket("wss://pumpportal.fun/api/data");
  activeWs = ws;
  ws.onopen = () => { wsStatus = "connected"; wsBackoff = 1000; ws.send(JSON.stringify({ method: "subscribeNewToken" })); };
  ws.onmessage = (e) => { try { onCreate(JSON.parse(e.data)); } catch { /* ignore */ } };
  ws.onclose = () => {
    if (activeWs === ws) activeWs = null;
    wsStatus = "reconnecting";
    if (!process.env.VERCEL) { setTimeout(connectFeed, wsBackoff); wsBackoff = Math.min(wsBackoff * 2, 30000); }
  };
  ws.onerror = () => { wsStatus = "error"; };
}

function onCreate(m) {
  if (m.txType !== "create" || !m.mint || !m.bondingCurveKey) return;
  state.stats.seen++;
  const s = state.settings, now = Date.now();
  const devPct = ((m.initialBuy || 0) / TOTAL_SUPPLY) * 100;
  const t = {
    mint: m.mint, curve: m.bondingCurveKey, dev: m.traderPublicKey, name: m.name, symbol: m.symbol,
    created: now, devPct, devSol: m.solAmount || 0,
    startMcap: m.marketCapSol, mcap: m.marketCapSol, peak: m.marketCapSol, inflow: 0,
    hist: [{ t: now, m: m.marketCapSol }], status: "watching",
  };
  tokens.set(t.mint, t);

  const keys = [String(m.name || "").toLowerCase().trim(), "$" + String(m.symbol || "").toLowerCase().trim()];
  const seen = (map, k) => map.has(k) && now - map.get(k) < 30 * 60000;
  if (s.skipDuplicateNames && keys.some((k) => seen(recentNames, k))) reject(t, "ناوی دووبارە (copycat)");
  if (s.skipSerialDevs && m.traderPublicKey && seen(recentDevs, m.traderPublicKey)) reject(t, "Dev کۆینی تری دروستکردووە (bot)");
  for (const k of keys) recentNames.set(k, now);
  if (m.traderPublicKey) recentDevs.set(m.traderPublicKey, now);
  if (devPct > s.maxDevBuyPct) reject(t, `Dev زۆری کڕی (${devPct.toFixed(0)}%)`);
  if (devPct < s.minDevBuyPct) reject(t, `Dev کەمی کڕی (کەمتر لە ${s.minDevBuyPct}%)`);
  if (gmgn.info().available && t.status === "watching") loadGmgn(t);
  if (s.instantBuy && !s.waitFirstBuyer && t.status === "watching" && state.running) tryBuy(t, `Instant buy (dev ${devPct.toFixed(1)}%)`);
}

async function loadGmgn(t) {
  try {
    t.gmgn = await gmgn.tokenStats(t.mint);
    const g = t.gmgn, s = state.settings;
    if (!g) return;
    if (g.honeypot === true || g.honeypot === 1 || g.honeypot === "1") reject(t, "GMGN: Honeypot");
    else if (g.rugRatio !== null && g.rugRatio > s.maxRugRatio) reject(t, `GMGN: Rug ratio (${g.rugRatio})`);
  } catch (e) { t.gmgn = { error: e.message }; }
}

// ---------------- prices: read the bonding curves via RPC ----------------
// The free public RPC allows only a few dozen calls per 10s. Stay under that budget (open positions
// get priority), and when it still says 429, pause briefly instead of hammering it.
class RpcBusy extends Error {}
let rpcPauseUntil = 0, rpcBackoff = 0, rpcLimitedSince = 0, rpcCalls = [];
const RPC_LIMIT_MSG = "RPC ی گشتی سنووردارە (429) — بۆت هێواشتر کار دەکات. بۆ خێرایی: لە «🔑 کلیلی جزدان» RPC URL ی تایبەت (Helius، بەخۆڕایی) دابنێ";
async function rpc(method, params, urgent = false) {
  const now = Date.now();
  if (now < rpcPauseUntil) throw new RpcBusy("paused");
  if (!sol.info().customRpc) {
    rpcCalls = rpcCalls.filter((x) => now - x < 10000);
    if (rpcCalls.length >= (urgent ? 36 : 26)) throw new RpcBusy("budget");
    rpcCalls.push(now);
  }
  const r = await fetch(sol.rpcUrl(), {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (r.status === 429) {
    const after = Number(r.headers.get("retry-after")) * 1000;
    rpcBackoff = Math.min(15000, rpcBackoff ? rpcBackoff * 2 : 1500);
    rpcPauseUntil = Date.now() + (after > 0 ? Math.min(after, 30000) : rpcBackoff);
    if (!rpcLimitedSince) rpcLimitedSince = Date.now();
    throw new RpcBusy("429");
  }
  rpcBackoff = 0; rpcLimitedSince = 0;
  const j = await r.json();
  if (j.error) throw new Error("RPC: " + j.error.message);
  return j.result;
}

const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
function decodeCurve(b64) {
  const b = Buffer.from(b64, "base64");
  if (b.length < 49) return null;
  const vTok = Number(b.readBigUInt64LE(8)), vSol = Number(b.readBigUInt64LE(16)), rSol = Number(b.readBigUInt64LE(32));
  const price = vSol / 1e9 / (vTok / 1e6); // SOL per token
  return { price, mcap: price * TOTAL_SUPPLY, realSol: rSol / 1e9, complete: b[48] === 1 };
}

function tracked() {
  const s = state.settings, now = Date.now(), list = [];
  for (const t of tokens.values()) {
    if (t.position) list.push(t);
    else if (t.status === "watching" && now - t.created <= s.maxEntryAgeSec * 1000) list.push(t);
    else if (t.soldAt && now - t.soldAt < AFTER_SALE_MS) list.push(t); // after the sale: keep drawing the chart
  }
  return list.slice(-100);
}

async function updateCurves(list = tracked(), urgent = false) {
  if (!list.length) return;
  const res = await rpc("getMultipleAccounts", [list.map((t) => t.curve), { encoding: "base64", commitment: "processed" }], urgent);
  const now = Date.now();
  res.value.forEach((acc, i) => {
    if (!acc) return;
    const t = list[i], c = acc.owner === PUMP_PROGRAM ? decodeCurve(acc.data[0]) : null;
    if (!c) { // not a pump.fun curve (other launchpad, or closed): stop tracking it
      if (!t.position) reject(t, "curve ی pump.fun نییە");
      else if (!t.price) t.complete = true;
      return;
    }
    t.price = c.price; t.mcap = c.mcap; t.complete = c.complete;
    if (t.lastRealSol !== undefined && c.realSol > t.lastRealSol + 0.05) t.buyWaves = (t.buyWaves || 0) + 1;
    t.lastRealSol = c.realSol;
    t.inflow = c.realSol - t.devSol; // SOL put in by everyone except the creator's first buy
    if (c.mcap > t.peak) t.peak = c.mcap;
    t.hist.push({ t: now, m: c.mcap });
    if (t.hist.length > 400) t.hist.shift();
  });
}

// ---------------- entry ----------------
// Instant buy, but only once a real buyer (not the dev) has shown up: skips the coins nobody wants
function checkFirstBuyer(t) {
  const s = state.settings, age = (Date.now() - t.created) / 1000;
  if (!s.instantBuy || !s.waitFirstBuyer || t.status !== "watching" || t.price === undefined) return null;
  if (age > s.firstBuyerMaxSec || t.complete) return null;
  const rise = ((t.mcap - t.startMcap) / t.startMcap) * 100, drop = ((t.peak - t.mcap) / t.peak) * 100;
  if (t.inflow < s.firstBuyerMinSol) return null;     // nobody (real) has bought yet
  if (rise > s.firstBuyerMaxRisePct) return null;      // already pumped: too late
  if (drop > 5) return null;                           // the buyer is already selling
  return `First buyer: +${t.inflow.toFixed(2)} SOL in ${age.toFixed(0)}s, +${rise.toFixed(0)}%, dev ${t.devPct.toFixed(1)}%`;
}

function checkEntry(t) {
  const s = state.settings, age = (Date.now() - t.created) / 1000;
  t.rise = ((t.mcap - t.startMcap) / t.startMcap) * 100;
  t.drop = ((t.peak - t.mcap) / t.peak) * 100;
  if (t.status !== "watching" || t.price === undefined) return null;
  if (t.complete) return reject(t, "لە curve دەرچوو");
  if (age > s.maxEntryAgeSec) return reject(t, "کات تەواو بوو، momentum نەبوو");
  if (t.rise > s.maxRisePct) return reject(t, "زۆر بەرز بووەتەوە (درەنگە)");
  if (t.mcap > s.maxMcapSol) return reject(t, "Market cap زۆرە");
  if (t.drop > s.maxDropFromPeakPct && t.rise > 0) return reject(t, "دوای لووتکە دابەزی");
  if (t.mcap < s.minMcapSol || t.inflow < s.minInflowSol || t.rise < s.minRisePct) return null; // keep watching
  if (age < s.minEntryAgeSec) return null;                       // too early: one buy can fake momentum
  if ((t.buyWaves || 0) < s.minBuyWaves) return null;            // need many separate buys, not one big one
  const ago10 = t.hist.filter((h) => h.t <= Date.now() - 10000).pop();
  t.rise10 = ago10 ? (t.mcap / ago10.m - 1) * 100 : 0;
  if (t.rise10 < s.minRise10sPct) return null;                   // momentum must still be going now
  if (gmgn.info().available && !t.gmgn) return null; // wait for GMGN stats
  if (!t.holders) { loadHolders(t); return null; }     // check who holds the supply before buying
  if (t.holders.error) return null;
  if (t.holders.one > s.maxOneHolderPct) return reject(t, `یەک wallet زۆری هەیە (${t.holders.one.toFixed(0)}%)`);
  if (t.holders.top10 > s.maxTop10HolderPct) return reject(t, `Top 10 زۆریان هەیە (${t.holders.top10.toFixed(0)}%)`);
  return `Momentum: +${t.rise.toFixed(0)}% in ${age.toFixed(0)}s, ${t.buyWaves} buy waves, +${t.rise10.toFixed(0)}% last 10s, +${t.inflow.toFixed(1)} SOL in, dev ${t.devPct.toFixed(1)}%`;
}

const busy = new Set();
// Biggest token accounts via RPC. The biggest one is the bonding curve itself, so it is left out.
async function loadHolders(t) {
  if (t.holdersLoading) return;
  t.holdersLoading = true;
  try {
    const r = await rpc("getTokenLargestAccounts", [t.mint, { commitment: "processed" }]);
    const amounts = r.value.map((a) => Number(a.uiAmount || 0)).sort((a, b) => b - a).slice(1);
    const pct = (x) => (x / TOTAL_SUPPLY) * 100;
    t.holders = { one: pct(amounts[0] || 0), top10: pct(amounts.slice(0, 10).reduce((a, x) => a + x, 0)) };
  } catch (e) {
    t.holders = { error: e.message };
    setTimeout(() => { t.holders = null; t.holdersLoading = false; }, 3000); // retry
    return;
  }
  t.holdersLoading = false;
}

// readable text for any thrown value (some Solana errors have no .message)
function errText(e) {
  if (!e) return "هەڵەی نەناسراو";
  let m = e.message || (typeof e === "string" ? e : "");
  if (!m) { try { m = JSON.stringify(e); } catch { m = String(e); } }
  if (Array.isArray(e.logs) && e.logs.length) m += " | " + e.logs.slice(-2).join(" | ");
  return m.slice(0, 300);
}
const LIVE_RESERVE_SOL = 0.005;
const PLATFORM_FEE_PCT = 1.75; // pump.fun bonding curve 1.25% + PumpPortal 0.5%, on each buy and each sell // token-account rent + network fee kept aside on every live buy

async function tryBuy(t, reason) {
  const s = state.settings;
  if (busy.has(t.mint) || t.position) return;
  if ([...tokens.values()].filter((x) => x.position).length >= s.maxPositions) return;
  busy.add(t.mint);
  try {
    if (!state.liveMode) {
      if (state.sol < s.tradeSol) return;
      const price = t.price || t.mcap / TOTAL_SUPPLY;
      state.sol -= s.tradeSol;
      t.position = { live: false, amount: (s.tradeSol * (1 - s.feePct / 100)) / price, entry: price, cost: s.tradeSol, t: Date.now(), peak: price };
    } else {
      // fee on ONE side = pump.fun 1.25% + PumpPortal 0.5% + priority/base fee as a share of the trade.
      // The priority fee does not shrink with the trade, so small trades pay a much bigger %.
      const sidePct = PLATFORM_FEE_PCT + (s.priorityFeeSol + 0.000005) / s.tradeSol * 100;
      if (sidePct > s.maxFeePct) {
        const minTrade = (s.priorityFeeSol + 0.000005) / ((s.maxFeePct - PLATFORM_FEE_PCT) / 100);
        state.lastError = s.maxFeePct <= PLATFORM_FEE_PCT
          ? `fee ی pump.fun + PumpPortal خۆی ${PLATFORM_FEE_PCT}٪ ـە، بۆیە «زۆرترین fee» دەبێت لە ${PLATFORM_FEE_PCT}٪ زیاتر بێت`
          : `fee ی هەر لایەک (کڕین یان فرۆشتن) دەبێتە ${sidePct.toFixed(1)}٪، زیاتر لە ${s.maxFeePct}٪ — بۆت ناکڕێت. بڕی کڕین لانیکەم ${minTrade.toFixed(4)} SOL بکە، یان Priority fee کەم بکەرەوە.`;
        return;
      }
      const need = s.tradeSol + s.priorityFeeSol + LIVE_RESERVE_SOL;
      const have = await sol.solBalance(); // fresh: also used to measure the real cost of this buy
      if (have < need) {
        state.lastError = `باڵانسی جزدان بەس نییە: ${have.toFixed(4)} SOL هەیە، بۆ هەر کڕینێک ${need.toFixed(4)} SOL پێویستە (بڕی کڕین + fee). SOL بخەرە جزدانەکە یان «بڕی هەر کڕینێک» کەم بکەرەوە.`;
        return;
      }
      const sig = await sol.pumpTrade("buy", t.mint, s.tradeSol, s.slippagePct, s.priorityFeeSol);
      const [amount, after] = await Promise.all([sol.tokenBalance(t.mint), sol.solBalance()]);
      if (!amount) throw new Error("کڕین سەرکەوت بەڵام تۆکێن نەبینرا " + sig);
      state.wallet = { sol: after };
      // cost = what really left the wallet (price + all fees + token-account rent), so the PnL shown is the truth.
      // entry stays price-based so the exit rules behave exactly as before.
      const realCost = Math.max(s.tradeSol, have - after);
      t.position = { live: true, amount, entry: s.tradeSol / amount, cost: realCost, t: Date.now(), peak: s.tradeSol / amount, sig };
    }
    t.status = "bought"; state.stats.bought++;
    log(t, "BUY", t.position.entry, t.position.cost, null, reason, t.position.sig, t.position.live);
  } catch (e) {
    state.lastError = `${t.symbol}: کڕین سەرنەکەوت — ${errText(e)}`; reject(t, "کڕین سەرنەکەوت");
    if (state.liveMode) sol.solBalance().then((b) => { state.wallet = { sol: b }; }).catch(() => {});
  } finally { busy.delete(t.mint); }
}

// ---------------- exit ----------------
function checkExit(t) {
  const s = state.settings, p = t.position;
  if (!t.price) return null;
  if (t.price > p.peak) { p.peak = t.price; p.peakT = Date.now(); }
  const gain = ((t.price - p.entry) / p.entry) * 100;
  const peakGain = ((p.peak - p.entry) / p.entry) * 100;
  const fromPeak = ((p.peak - t.price) / p.peak) * 100;
  const held = (Date.now() - p.t) / 1000;
  const g = `${gain >= 0 ? "+" : ""}${gain.toFixed(0)}%`;
  p.gain = gain;
  if (gain >= s.takeProfitPct) return `Take profit ${g}`;
  if (peakGain >= s.trailStartPct && fromPeak >= s.trailPct) return `Trailing stop: peak +${peakGain.toFixed(0)}%, sold ${g}`;
  if (gain <= -s.stopLossPct) return `Stop loss ${g}`;
  if (t.complete) return `Migrated off the curve ${g}`;
  const sinceHigh = (Date.now() - (p.peakT || p.t)) / 1000;
  if (p.realSolAtBuy === undefined && t.lastRealSol !== undefined) p.realSolAtBuy = t.lastRealSol;
  if (peakGain >= s.floorStartPct && gain < s.floorPct) return `Protect profit: peak +${peakGain.toFixed(0)}%, sold ${g}`;
  if (held >= s.deadSec && p.realSolAtBuy !== undefined && t.lastRealSol - p.realSolAtBuy < 0.3 && gain < 5) return `No buyers in ${s.deadSec}s ${g}`;
  if (gain >= s.lockProfitPct && sinceHigh >= s.profitStallSec) return `Lock profit: no new high for ${s.profitStallSec}s ${g}`;
  if (sinceHigh >= s.stallSec && gain < 5) return `Stalled ${s.stallSec}s, no new high ${g}`;
  if (held >= s.maxHoldSec) return `Max hold ${s.maxHoldSec}s ${g}`;
  return null;
}

async function sell(t, reason) {
  const s = state.settings, p = t.position;
  if (busy.has(t.mint) || !p) return;
  busy.add(t.mint);
  try {
    let got, sig;
    if (!p.live) {
      const price = t.price || p.peak || p.entry; // price may not be read yet right after a restart
      got = p.amount * price * (1 - s.feePct / 100);
      state.sol += got;
    } else {
      if (!sol.available()) throw new Error("جزدان ئامادە نییە");
      const before = await sol.solBalance();
      sig = await sol.pumpTrade("sell", t.mint, "100%", s.slippagePct, s.priorityFeeSol);
      let after = await sol.solBalance();
      // close the now-empty token account: brings back the ~0.002 SOL rent paid when buying
      try { const c = await sol.closeEmptyTokenAccounts(t.mint); if (c.closed) after = await sol.solBalance(); }
      catch (e) { console.error("close account:", errText(e)); }
      got = Math.max(0, after - before);
      state.wallet = { sol: after };
    }
    log(t, "SELL", t.price || p.entry, got, got - p.cost, reason, sig, p.live, {
      entryMcap: p.entry * TOTAL_SUPPLY, peakMcap: p.peak * TOTAL_SUPPLY, holdSec: (Date.now() - p.t) / 1000,
      peakGain: (p.peak / p.entry - 1) * 100, cost: p.cost,
    });
    t.position = null; t.status = "sold"; t.soldAt = Date.now(); archive(t);
  } catch (e) {
    state.lastError = `${t.symbol}: فرۆشتن سەرنەکەوت — ${errText(e)}`;
  } finally { busy.delete(t.mint); }
}

function log(t, side, price, solAmt, pnl, reason, sig, live, extra = {}) {
  state.trades.unshift({ t: Date.now(), mint: t.mint, symbol: t.symbol, side, price, sol: solAmt, pnl, reason, live: !!live, sig, solUsd: state.solUsd,
    mcap: price * TOTAL_SUPPLY, devPct: t.devPct, ageSec: (Date.now() - t.created) / 1000, inflow: t.inflow, ...extra });
  state.trades = state.trades.slice(0, 500);
}

// ---------------- loops ----------------
let lastErrSeen = null, lastErrAt = 0, lastSlowAt = 0, pumping = null;
async function tickStep() {
  try {
    await updateCurves();
    // an error stays on the dashboard for 60s, then disappears if things work again
    if (state.lastError !== lastErrSeen) { lastErrSeen = state.lastError; lastErrAt = Date.now(); }
    else if (state.lastError && Date.now() - lastErrAt > 60000) { state.lastError = null; lastErrSeen = null; }
    for (const t of tracked()) {
      if (t.position) {
        if (t.position.live !== state.liveMode) continue; // a position is closed by the mode that opened it
        const why = checkExit(t);
        if (why) await sell(t, why);
      } else {
        const why = checkFirstBuyer(t) || checkEntry(t);
        if (why && state.running) await tryBuy(t, why);
      }
    }
  } catch (e) {
    // short RPC limits are handled quietly; only say something if it lasts
    if (e instanceof RpcBusy) { if (rpcLimitedSince && Date.now() - rpcLimitedSince > 20000) state.lastError = RPC_LIMIT_MSG; }
    else state.lastError = errText(e);
  }
  const cutoff = Date.now() - 15 * 60000; // forget old tokens
  for (const [m, t] of tokens) if (!t.position && t.created < cutoff) tokens.delete(m);
}
async function tick() {
  await tickStep();
  setTimeout(tick, Math.max(500, state.settings.pollMs));
}

// Open positions only: read their curves much more often so exits fire sooner.
async function fastLoop() {
  try {
    const open = [...tokens.values()].filter((t) => t.position && t.position.live === state.liveMode);
    if (open.length) {
      await updateCurves(open, true);
      for (const t of open) { const why = checkExit(t); if (why) sell(t, why); }
    }
  } catch { /* the normal loop reports errors */ }
  setTimeout(fastLoop, Math.max(250, state.settings.fastPollMs));
}

async function slowStep() {
  lastSlowAt = Date.now();
  try {
    const j = await (await fetch("https://lite-api.jup.ag/price/v3?ids=" + sol.SOL_MINT, { signal: AbortSignal.timeout(8000) })).json();
    if (j[sol.SOL_MINT]) state.solUsd = j[sol.SOL_MINT].usdPrice;
  } catch { /* keep last */ }
  if (sol.available()) { try { state.wallet = { sol: await sol.solBalance() }; } catch { /* ignore */ } }
}
async function slowLoop() {
  await slowStep();
  setTimeout(slowLoop, 30000);
}

// On Vercel Functions, CPU freezes between HTTP requests; pump the WebSocket + curves during each dashboard poll.
function vercelPump() {
  if (!pumping) {
    pumping = (async () => {
      const remoteActive = await syncFromBlobIfRemoteActive();
      if (remoteActive) {
        if (!state.solUsd || Date.now() - lastSlowAt > 30000) await slowStep();
        return;
      }
      connectFeed();
      const jobs = [new Promise((r) => setTimeout(r, tokens.size ? 550 : 1000))];
      if (!state.solUsd || Date.now() - lastSlowAt > 30000) jobs.push(slowStep());
      await Promise.all(jobs);
      await tickStep();
      await save();
    })().finally(() => { pumping = null; });
  }
  return pumping;
}

// ---------------- http ----------------
function json(res, code, body) { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); }
function readBody(req) {
  return new Promise((resolve) => {
    let b = ""; req.on("data", (c) => (b += c));
    req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); } });
  });
}
function liveProblem() { const i = sol.info(); return i.available ? null : i.setupError || "جزدان ئامادە نییە"; }
function slim(t) { const { hist, ...rest } = t; return { ...rest, hist: hist.length > 120 ? hist.filter((_, i) => i % 3 === 0) : hist }; }

const requestHandler = async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  if (await handleHttpSecurity(req, res, p, readBody, json)) return;
  await ensureStarted();
  if (p === "/api/sparks" && req.method === "GET") {
    // small charts for the coins in the trades table: from the buy (minus a few s) to 2 min after the sale
    const out = {}, seenM = new Set();
    for (const tr of state.trades.slice(0, 60)) {
      if (seenM.has(tr.mint)) continue; seenM.add(tr.mint);
      const src = tokens.get(tr.mint) || charts.get(tr.mint);
      if (!src || !src.hist || src.hist.length < 2) continue;
      const mine = state.trades.filter((x) => x.mint === tr.mint);
      const from = Math.min(...mine.map((x) => x.t)) - 5000, to = Math.max(...mine.map((x) => x.t)) + AFTER_SALE_MS;
      const h = src.hist.filter((x) => x.t >= from && x.t <= to);
      if (h.length >= 2) out[tr.mint] = thin(h, 48).map((x) => [x.t, +x.m.toFixed(3)]);
    }
    return json(res, 200, out);
  }
  if (p === "/api/chart" && req.method === "GET") {
    const mint = url.searchParams.get("mint"), t = tokens.get(mint);
    const c = t ? { ...slim(t), hist: thin(t.hist) } : charts.get(mint) || null;
    return json(res, 200, { token: c, trades: state.trades.filter((x) => x.mint === mint) });
  }
  if (p === "/api/state" && req.method === "GET") {
    if (process.env.VERCEL) await vercelPump();
    const all = [...tokens.values()].sort((a, b) => b.created - a.created);
    const open = all.filter((t) => t.position);
    const held = open.filter((t) => !t.position.live).reduce((a, t) => a + t.position.amount * (t.price || t.position.entry), 0);
    const { positions, recentNames: _n, recentDevs: _d, ...rest } = state;
    return json(res, 200, {
      ...rest, equity: state.sol + held, feed: wsStatus,
      tokens: all.slice(0, 50).map(slim), open: open.map(slim),
      liveInfo: { ...sol.info(), problem: liveProblem() }, gmgnInfo: gmgn.info(),
    });
  }
  if (p === "/api/start" && req.method === "POST") { state.running = true; await persist(); return json(res, 200, { ok: true }); }
  if (p === "/api/stop" && req.method === "POST") { state.running = false; await persist(); return json(res, 200, { ok: true }); }
  if (p === "/api/reset" && req.method === "POST") {
    if ([...tokens.values()].some((t) => t.position && t.position.live)) return json(res, 400, { error: "پۆزیشنی ڕاستەقینەت هەیە — سەرەتا بیفرۆشە" });
    for (const t of tokens.values()) t.position = null;
    state = freshState(state.settings); await persist(); return json(res, 200, { ok: true });
  }
  if (p === "/api/sell" && req.method === "POST") {
    const body = await readBody(req), t = tokens.get(body.mint);
    if (!t || !t.position) return json(res, 400, { error: "پۆزیشن نییە" });
    await sell(t, "Manual sell"); await persist(); return json(res, 200, { ok: true });
  }
  if (p === "/api/live" && req.method === "POST") {
    const body = await readBody(req);
    if (body.on) { const pr = liveProblem(); if (pr) return json(res, 400, { error: pr }); }
    state.liveMode = !!body.on; await persist(); return json(res, 200, { ok: true });
  }
  if (p === "/api/wallet" && req.method === "POST") {
    // the key is written to .env and kept in memory only; it is never sent back or logged
    if ([...tokens.values()].some((t) => t.position && t.position.live)) return json(res, 400, { error: "پۆزیشنی ڕاستەقینەت کراوەیە — سەرەتا بیفرۆشە، پاشان کلیل بگۆڕە" });
    const body = await readBody(req);
    try {
      if (body.remove) { await sol.removeKey(); state.liveMode = false; state.wallet = null; save(); return json(res, 200, { ok: true }); }
      const address = await sol.setKey(body.privateKey, body.rpcUrl);
      state.liveMode = false; state.wallet = null; save(); // live always starts OFF with a new key
      return json(res, 200, { ok: true, address });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === "/api/reclaim" && req.method === "POST") {
    if (!sol.available()) return json(res, 400, { error: "جزدان ئامادە نییە" });
    try {
      const r = await sol.closeEmptyTokenAccounts();
      state.wallet = { sol: await sol.solBalance() };
      return json(res, 200, { ok: true, ...r });
    } catch (e) { return json(res, 400, { error: errText(e) }); }
  }
  if (p === "/api/settings" && req.method === "POST") {
    const body = await readBody(req);
    const next = { ...state.settings };
    for (const k of Object.keys(DEFAULT_SETTINGS)) if (body[k] !== undefined && body[k] !== "") next[k] = Number(body[k]);
    // refuse combinations that make buying impossible
    const bad = [];
    for (const [k, v] of Object.entries(next)) if (!Number.isFinite(v)) bad.push(`${k} ژمارە نییە`);
    if (next.maxEntryAgeSec < next.minEntryAgeSec + 5) bad.push(`«کڕین تا چەند چرکە» (${next.maxEntryAgeSec}) دەبێت لانیکەم ${next.minEntryAgeSec + 5} بێت`);
    if (next.maxRisePct <= next.minRisePct) bad.push(`زۆرترین بەرزبوونەوە (${next.maxRisePct}%) دەبێت لە کەمترین (${next.minRisePct}%) زیاتر بێت`);
    if (next.maxDropFromPeakPct < 3) bad.push(`زۆرترین دابەزین لە لووتکە (${next.maxDropFromPeakPct}%) زۆر کەمە، لانیکەم 3`);
    if (next.maxDevBuyPct <= next.minDevBuyPct) bad.push(`زۆرترین کڕینی Dev دەبێت لە کەمترین زیاتر بێت`);
    if (next.maxMcapSol <= next.minMcapSol) bad.push(`زۆرترین Mcap دەبێت لە کەمترین زیاتر بێت`);
    if (next.maxFeePct <= PLATFORM_FEE_PCT) bad.push(`زۆرترین fee (${next.maxFeePct}%) دەبێت لە ${PLATFORM_FEE_PCT}% زیاتر بێت — ئەوە fee ی نەگۆڕی pump.fun + PumpPortal ـە`);
    if (bad.length) return json(res, 400, { error: "ڕێکخستن پاشەکەوت نەکرا — بەم ژمارانە بۆت هیچ ناکڕێت:\n• " + bad.join("\n• ") });
    state.settings = next;
    await persist(); return json(res, 200, { ok: true });
  }
  const file = p === "/" ? "index.html" : p.replace(/^\/+/, "");
  const full = path.join(__dirname, "public", path.normalize(file));
  if (!full.startsWith(path.join(__dirname, "public"))) { res.writeHead(403); return res.end(); }
  try {
    const buf = await fs.promises.readFile(full);
    const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };
    res.writeHead(200, { "Content-Type": types[path.extname(full)] || "application/octet-stream" });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
};
const server = http.createServer(requestHandler);

// An error inside a library (e.g. a 429 from the Solana RPC while confirming a transaction) must never
// stop the bot: open positions would be left without anyone watching them.
process.on("unhandledRejection", (e) => {
  console.error("unhandled:", errText(e));
  state.lastError = /429/.test(errText(e)) ? RPC_LIMIT_MSG : errText(e);
});
process.on("uncaughtException", (e) => {
  console.error("uncaught:", errText(e));
  state.lastError = errText(e);
});

let startPromise = null;
function ensureStarted() {
  if (!startPromise) {
    startPromise = Promise.all([sol.init(), gmgn.init(), USE_BLOB ? loadFromBlob() : null]).then(() => {
      connectFeed();
      if (!process.env.VERCEL) { tick(); slowLoop(); fastLoop(); }
    });
  }
  return startPromise;
}

if (require.main === module) {
  const isCloud = !!(process.env.VERCEL || process.env.RENDER);
  Promise.all([sol.init(), gmgn.init(), isCloud && USE_BLOB ? loadFromBlob() : null]).then(async () => {
    startPromise = Promise.resolve();
    if (!isCloud && USE_BLOB) await blobSave(true);
    server.listen(PORT, HOST, () => {
      console.log(`Sniper dashboard: http://${HOST}:${PORT}`);
      console.log(sol.available() ? `Live wallet: ${sol.info().address}` : `Live trading off: ${sol.info().setupError}`);
      console.log(gmgn.info().available ? "GMGN stats: on" : `GMGN stats off: ${gmgn.info().setupError}`);
      console.log(USE_BLOB ? (isCloud ? "Sync: Cloud <-> Vercel Blob ON" : "Sync: localhost -> Vercel Blob ON") : "Sync: local disk only");
      connectFeed(); tick(); slowLoop(); fastLoop();
    });
  });
}

module.exports = requestHandler;
