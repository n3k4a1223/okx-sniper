// Strategy for STRONG, VOLATILE established Solana coins: "buy the dip inside an uptrend, take a quick profit".
// Pure functions so the same code runs in the bot and in the backtest.
//
// COIN FILTER: days/weeks old, deep liquidity, big market cap, mint & freeze disabled, real (organic) volume,
//              price up over 24h, and it really moves (recent range big enough to pay fees many times).
// ENTRY (all must hold):
//   - UPTREND: price is above its trendMin-minute average and that average is rising
//   - DIP: price fell at least dipPct from the high of the last dipWindowMin minutes
//   - TURN: the dip has stopped — no new low for confirmSec and price is back above the dip low by turnPct
// EXIT: quick take profit; stop loss; trend broken (price falls clearly below the trend average); max hold.

const STRONG_DEFAULTS = {
  // coin filter
  minAgeDays: 7, minLiquidity: 300000, minMcap: 5000000, minOrganicScore: 30, maxWatch: 12, minRangePct: 1.5,
  // entry
  trendMin: 30, dipWindowMin: 15, dipPct: 2, confirmSec: 45, turnPct: 0.3,
  // exit
  takeProfitPct: 1.2, stopLossPct: 2.5, trendBreakPct: 1.5, maxHoldMin: 60,
  feePct: 0.3, // per side: Jupiter route + slippage on deep pools
};

const avg = (a) => a.reduce((s, x) => s + x.p, 0) / (a.length || 1);

// prices: [{t,p}] oldest first. Returns {reason} to buy, or {wait: "..."} with info for the dashboard.
function strongEntry(prices, s, now) {
  if (!prices.length || now - prices[0].t < s.trendMin * 60000 * 0.98) return { wait: "data" };
  const trend = prices.filter((x) => x.t > now - s.trendMin * 60000);
  const trendPrev = prices.filter((x) => x.t > now - (s.trendMin + 10) * 60000 && x.t <= now - 10 * 60000);
  const ma = avg(trend), maPrev = avg(trendPrev);
  const win = prices.filter((x) => x.t > now - s.dipWindowMin * 60000);
  const hi = Math.max(...win.map((x) => x.p));
  let lo = Infinity, loT = 0;
  for (const x of win) if (x.p <= lo) { lo = x.p; loT = x.t; }
  const p = prices[prices.length - 1].p;
  const rangePct = (hi / lo - 1) * 100, dip = (1 - lo / hi) * 100;
  const info = { ma, hi, lo, dip, rangePct };
  if (!(ma > maPrev)) return { wait: "trend", ...info };            // trend average must be rising
  if (!(lo > ma * (1 - s.trendBreakPct / 100))) return { wait: "trend", ...info }; // dip must not break the trend
  if (dip < s.dipPct) return { wait: "dip", ...info };              // no real dip yet
  if (now - loT < s.confirmSec * 1000) return { wait: "falling", ...info }; // still making new lows
  if (p < lo * (1 + s.turnPct / 100)) return { wait: "turn", ...info };     // not turned up yet
  if (p > hi * (1 - s.dipPct / 2 / 100)) return { wait: "late", ...info };  // already recovered most of it
  return { reason: `Dip ${dip.toFixed(1)}% in uptrend, turned up (low ${((now - loT) / 1000).toFixed(0)}s ago)`, ...info };
}

// pos: {entry, t}. Returns null or the reason to sell.
function strongExit(prices, pos, s, now) {
  const p = prices[prices.length - 1].p;
  const gain = (p / pos.entry - 1) * 100;
  pos.gain = gain;
  const g = `${gain >= 0 ? "+" : ""}${gain.toFixed(2)}%`;
  if (gain >= s.takeProfitPct) return `Take profit ${g}`;
  if (gain <= -s.stopLossPct) return `Stop loss ${g}`;
  const ma = avg(prices.filter((x) => x.t > now - s.trendMin * 60000));
  if (p < ma * (1 - s.trendBreakPct / 100)) return `Trend broken ${g}`;
  if (now - pos.t >= s.maxHoldMin * 60000) return `Max hold ${s.maxHoldMin}m ${g}`;
  return null;
}

// Jupiter token object → null if OK, else the reason it is not a strong coin.
function strongFilter(t, s) {
  const a = t.audit || {}, created = (t.firstPool && t.firstPool.createdAt) || t.createdAt;
  const ageD = created ? (Date.now() - Date.parse(created)) / 864e5 : 0;
  if (a.mintAuthorityDisabled !== true || a.freezeAuthorityDisabled !== true) return "Mint/Freeze کراوەیە";
  if (ageD < s.minAgeDays) return "نوێیە (کۆن نییە)";
  if ((t.liquidity || 0) < s.minLiquidity) return "Liquidity کەمە";
  if ((t.mcap || 0) < s.minMcap) return "Market cap بچووکە";
  if ((t.organicScore || 0) < s.minOrganicScore) return "Organic score نزمە";
  if (!(t.stats24h && t.stats24h.priceChange > 0)) return "لە ٢٤ کاتژمێردا بەهێز نییە";
  return null;
}

module.exports = { STRONG_DEFAULTS, strongEntry, strongExit, strongFilter };
