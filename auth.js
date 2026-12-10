const crypto = require("crypto");
const os = require("os");
const path = require("path");

const HOST = process.env.HOST || (process.env.VERCEL || process.env.RAILWAY_ENVIRONMENT_ID || process.env.RENDER || process.env.FLY_APP_NAME ? "0.0.0.0" : "127.0.0.1");
const DATA_DIR = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || (process.env.VERCEL ? path.join(os.tmpdir(), "okx-data") : path.join(__dirname, "data"));
const COOKIE_NAME = "okx_session";

function password() {
  return (process.env.DASHBOARD_PASSWORD || "").trim();
}

function isLocalHostBind() {
  return HOST === "127.0.0.1" || HOST === "localhost" || HOST === "::1";
}

function expectedToken(pw) {
  return crypto.createHmac("sha256", "okx-dashboard-session-v1").update(pw).digest("hex");
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isAuthenticated(req, pw) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE_NAME] && safeEqual(cookies[COOKIE_NAME], expectedToken(pw))) return true;
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), pw)) return true;
  return false;
}

function sameOriginPost(req) {
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  if (!host) return false;
  if (!/application\/json/i.test(req.headers["content-type"] || "")) return false;
  const origin = req.headers.origin;
  if (origin) {
    try { if (new URL(origin).host !== host) return false; } catch { return false; }
  } else if (req.headers.referer) {
    try { if (new URL(req.headers.referer).host !== host) return false; } catch { return false; }
  }
  return true;
}

const loginFailures = new Map();
function clientIp(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
}
function tooManyAttempts(ip) {
  const now = Date.now();
  const arr = (loginFailures.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length) loginFailures.set(ip, arr); else loginFailures.delete(ip);
  return arr.length >= 8;
}
function recordFailure(ip) {
  const arr = loginFailures.get(ip) || [];
  arr.push(Date.now());
  loginFailures.set(ip, arr);
}

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="ckb" dir="rtl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>چوونەژوورەوە — داشبۆردی بۆت</title>
<style>
  :root { --bg:#0b0f17; --panel:#121826; --panel2:#182033; --border:#232c42; --text:#e6ebf5; --muted:#8b95ad; --accent:#7c6cff; --red:#f0506e; --gold:#f5b84a; }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:20px;
         background:radial-gradient(900px 500px at 80% -10%, #1d1b4a66, transparent), var(--bg);
         color:var(--text); font-family:"Segoe UI",Tahoma,sans-serif; }
  .box { width:100%; max-width:390px; background:var(--panel); border:1px solid var(--border); border-radius:16px; padding:26px; box-shadow:0 20px 50px rgba(0,0,0,.45); }
  .logo { width:48px; height:48px; border-radius:13px; background:linear-gradient(135deg,var(--gold),var(--red)); display:grid; place-items:center; font-size:22px; margin-bottom:14px; }
  h1 { margin:0 0 6px; font-size:20px; }
  p { margin:0 0 18px; color:var(--muted); font-size:13px; line-height:1.7; }
  label { display:block; font-size:12px; color:var(--muted); margin-bottom:6px; }
  input { width:100%; padding:11px 12px; border-radius:10px; border:1px solid var(--border); background:var(--panel2); color:var(--text); font-size:14px; direction:ltr; outline:none; }
  input:focus { border-color:var(--accent); }
  button { width:100%; margin-top:14px; padding:11px; border:0; border-radius:10px; background:var(--accent); color:#fff; font-weight:700; font-size:14px; cursor:pointer; font-family:inherit; }
  button:hover { filter:brightness(1.1); }
  .err { margin-top:12px; padding:9px 12px; border-radius:9px; background:#f0506e1f; border:1px solid #f0506e55; color:#ffb3c1; font-size:12.5px; display:none; }
</style>
</head>
<body>
  <form class="box" id="f">
    <div class="logo">🔒</div>
    <h1>داشبۆردی پارێزراو</h1>
    <p>تکایە پاسۆردی داشبۆرد بنووسە بۆ کردنەوەی کۆنتڕۆڵی بۆتەکە.</p>
    <label>پاسۆرد (DASHBOARD_PASSWORD)</label>
    <input id="pw" type="password" autocomplete="current-password" placeholder="••••••••••••" required autofocus />
    <button type="submit" id="btn">چوونەژوورەوە</button>
    <div class="err" id="err"></div>
  </form>
<script>
document.getElementById("f").onsubmit = async (e) => {
  e.preventDefault();
  const btn = document.getElementById("btn"), err = document.getElementById("err");
  btn.disabled = true; err.style.display = "none";
  try {
    const r = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: document.getElementById("pw").value })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && j.ok) { location.reload(); return; }
    err.textContent = j.error || "پاسۆرد هەڵەیە";
    err.style.display = "block";
  } catch {
    err.textContent = "پەیوەندی بە سێرڤەرەوە نییە";
    err.style.display = "block";
  } finally { btn.disabled = false; }
};
</script>
</body>
</html>`;

// Returns true if the request was already handled (response sent), or false to continue to app routes.
async function handleHttpSecurity(req, res, pathname, readBody, json) {
  if (pathname === "/healthz" && req.method === "GET") {
    json(res, 200, { ok: true });
    return true;
  }

  if (req.method === "POST" && !sameOriginPost(req)) {
    json(res, 403, { error: "forbidden" });
    return true;
  }

  const pw = password();
  if (!pw) {
    if (!isLocalHostBind()) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("بۆ پاراستنی جزدانەکەت، پێویستە گۆڕاوی DASHBOARD_PASSWORD لە ڕێکخستنەکانی سێرڤەر (Environment Variables) دابنرێت.");
      return true;
    }
    return false;
  }

  const isHttps = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";

  if (pathname === "/api/login" && req.method === "POST") {
    const ip = clientIp(req);
    if (tooManyAttempts(ip)) {
      json(res, 429, { error: "زۆر هەوڵت دا — تکایە خولەکێک بوەستە" });
      return true;
    }
    const body = await readBody(req);
    if (!body.password || !safeEqual(String(body.password).trim(), pw)) {
      recordFailure(ip);
      json(res, 401, { error: "پاسۆرد هەڵەیە" });
      return true;
    }
    const cookie = `${COOKIE_NAME}=${expectedToken(pw)}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Strict${isHttps ? "; Secure" : ""}`;
    res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": cookie });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (pathname === "/api/logout" && req.method === "POST") {
    const cookie = `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict${isHttps ? "; Secure" : ""}`;
    res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": cookie });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (!isAuthenticated(req, pw)) {
    if (pathname.startsWith("/api/")) {
      json(res, 401, { error: "تکایە سەرەتا بچۆ ژوورەوە" });
      return true;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(LOGIN_HTML);
    return true;
  }

  return false;
}

module.exports = { HOST, DATA_DIR, handleHttpSecurity };
