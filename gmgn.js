// Optional GMGN stats through GMGN's official OpenAPI client (npm package gmgn-cli).
// Turned on when GMGN_API_KEY is in .env (get one at https://gmgn.ai/ai).

let client = null, setupError = "GMGN_API_KEY لە .env دا نییە";

async function init() {
  const key = (process.env.GMGN_API_KEY || "").trim();
  if (!key) return;
  try {
    const { OpenApiClient } = await import("gmgn-cli/dist/client/OpenApiClient.js");
    client = new OpenApiClient({ apiKey: key, host: "https://openapi.gmgn.ai" });
    setupError = null;
  } catch (e) {
    setupError = "GMGN client: " + e.message;
  }
}

function info() { return { available: !!client, setupError }; }

// Find a field anywhere in GMGN's response (its exact shape is not documented).
function find(obj, test, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 5) return undefined;
  for (const [k, v] of Object.entries(obj)) {
    if (test(k) && (typeof v !== "object" || v === null)) return v;
  }
  for (const v of Object.values(obj)) {
    const r = find(v, test, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

function flat(obj, out = {}, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 4) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v !== null && typeof v === "object") flat(v, out, depth + 1);
    else if (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length < 40)) out[k] = v;
  }
  return out;
}

// Returns { honeypot, rugRatio, top10, raw } — raw holds every simple field GMGN returned (shown on the dashboard).
async function tokenStats(mint) {
  if (!client) return null;
  const [sec, inf] = await Promise.all([
    client.getTokenSecurity("sol", mint).catch((e) => ({ error: e.message })),
    client.getTokenInfo("sol", mint).catch((e) => ({ error: e.message })),
  ]);
  const raw = { ...flat(inf), ...flat(sec) };
  const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
  return {
    honeypot: find(sec, (k) => k === "is_honeypot"),
    rugRatio: num(find(sec, (k) => k === "rug_ratio")),
    top10: num(find(sec, (k) => /top_?10/i.test(k))),
    error: sec.error || null,
    raw,
  };
}

module.exports = { init, info, tokenStats };
