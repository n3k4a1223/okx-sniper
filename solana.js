// Live trading on Solana through Jupiter (https://jup.ag).
// Only used when LIVE_TRADING=true in .env AND live mode is switched on in the dashboard.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { Connection, Keypair, PublicKey, VersionedTransaction, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = require("@solana/web3.js");

const JUP = "https://lite-api.jup.ag/swap/v1";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const SOL_FEE_RESERVE = 0.01; // SOL always kept for network fees

// --- tiny .env reader (no extra package) ---
function envFilePath() {
  const dataDir = process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || (process.env.VERCEL ? path.join(os.tmpdir(), "okx-data") : null);
  if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    return path.join(dataDir, ".env");
  }
  return path.join(__dirname, ".env");
}
function loadEnv() {
  for (const file of [envFilePath(), path.join(__dirname, ".env")]) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}
loadEnv();

let wallet = null, conn = null, setupError = null;

// turn a base58 string or a [1,2,...] JSON array into a Keypair; throws a short message (never echoes the key)
async function parseKey(key) {
  key = String(key || "").trim();
  if (!key) throw new Error("کلیل بەتاڵە");
  const { default: bs58 } = await import("bs58");
  let secret;
  try { secret = key.startsWith("[") ? Uint8Array.from(JSON.parse(key)) : bs58.decode(key); }
  catch { throw new Error("شێوەی کلیلەکە هەڵەیە — دەبێت base58 یان [1,2,...] بێت"); }
  if (secret.length !== 64) throw new Error(`کلیلەکە ${secret.length} بایتە، دەبێت 64 بێت (Private key، نەک ناونیشانی جزدان)`);
  try { return Keypair.fromSecretKey(secret); } catch { throw new Error("کلیلەکە دروست نییە"); }
}

async function init() {
  wallet = null;
  if (process.env.LIVE_TRADING !== "true") { setupError = "کلیلی جزدان دانەنراوە"; return; }
  const key = (process.env.SOLANA_PRIVATE_KEY || "").trim();
  if (!key) { setupError = "کلیلی جزدان دانەنراوە"; return; }
  try {
    wallet = await parseKey(key);
    conn = new Connection(rpcUrl(), "confirmed");
    setupError = null;
  } catch (e) {
    setupError = "Private key هەڵەیە: " + e.message;
  }
}

function rpcUrl() { return process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com"; }

// write / remove keys in .env (other lines are kept as they are)
function writeEnv(updates) {
  const file = envFilePath();
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : [];
  const done = new Set();
  const out = [];
  for (const line of lines) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (m && m[1] in updates) {
      if (done.has(m[1])) continue;
      done.add(m[1]);
      if (updates[m[1]] !== null) out.push(`${m[1]}=${updates[m[1]]}`);
      continue;
    }
    out.push(line);
  }
  for (const [k, v] of Object.entries(updates)) if (!done.has(k) && v !== null) out.push(`${k}=${v}`);
  while (out.length && out[out.length - 1] === "") out.pop();
  fs.writeFileSync(file, out.join("\n") + "\n", { mode: 0o600 });
  for (const [k, v] of Object.entries(updates)) { if (v === null) delete process.env[k]; else process.env[k] = String(v); }
}

// set the wallet from the dashboard. Validates first; .env is only changed if the key is good.
// save only the RPC URL (the wallet key stays as it is)
function setRpc(rpc) {
  rpc = String(rpc || "").trim();
  if (!/^https:\/\/[^\s]+$/.test(rpc)) throw new Error("RPC URL دەبێت بە https:// دەست پێ بکات");
  writeEnv({ SOLANA_RPC_URL: rpc });
  if (wallet) conn = new Connection(rpcUrl(), "confirmed");
}
function customRpc() { return !!process.env.SOLANA_RPC_URL; }

async function setKey(key, rpc) {
  rpc = String(rpc || "").trim();
  if (!String(key || "").trim() && rpc) { setRpc(rpc); return wallet ? wallet.publicKey.toBase58() : null; }
  const kp = await parseKey(key);
  if (rpc && !/^https:\/\/[^\s]+$/.test(rpc)) throw new Error("RPC URL دەبێت بە https:// دەست پێ بکات");
  const { default: bs58 } = await import("bs58");
  const updates = { LIVE_TRADING: "true", SOLANA_PRIVATE_KEY: bs58.encode(kp.secretKey) };
  if (rpc) updates.SOLANA_RPC_URL = rpc;
  writeEnv(updates);
  wallet = kp;
  conn = new Connection(rpcUrl(), "confirmed");
  setupError = null;
  return kp.publicKey.toBase58();
}

async function removeKey() {
  writeEnv({ SOLANA_PRIVATE_KEY: null, LIVE_TRADING: null });
  wallet = null; setupError = "کلیلی جزدان دانەنراوە";
}

function available() { return !!wallet; }
function info() { return { available: !!wallet, address: wallet ? wallet.publicKey.toBase58() : null, setupError, customRpc: customRpc() }; }

// raw balance (smallest unit) and decimals of a mint in the wallet
async function balance(mint) {
  if (mint === SOL_MINT) {
    const lamports = await conn.getBalance(wallet.publicKey);
    return { raw: BigInt(lamports), decimals: 9 };
  }
  const res = await conn.getParsedTokenAccountsByOwner(wallet.publicKey, { mint: new PublicKey(mint) });
  let raw = 0n, decimals = 0;
  for (const a of res.value) {
    const t = a.account.data.parsed.info.tokenAmount;
    raw += BigInt(t.amount); decimals = t.decimals;
  }
  if (!res.value.length) {
    const m = await conn.getParsedAccountInfo(new PublicKey(mint));
    decimals = m.value ? m.value.data.parsed.info.decimals : 0;
  }
  return { raw, decimals };
}

async function balances(baseMint, quoteMint) {
  const [b, q, s] = await Promise.all([balance(baseMint), balance(quoteMint), balance(SOL_MINT)]);
  const ui = (x) => Number(x.raw) / 10 ** x.decimals;
  return { base: ui(b), quote: ui(q), sol: ui(s) };
}

// swap `amountRaw` of inputMint into outputMint. Returns { signature, inAmount, outAmount } in UI units.
async function swap(inputMint, outputMint, amountRaw, slippageBps, inDecimals, outDecimals) {
  const q = await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amountRaw}&slippageBps=${slippageBps}`,
    { signal: AbortSignal.timeout(15000) });
  const quote = await q.json();
  if (!q.ok || quote.error) throw new Error("Jupiter quote: " + (quote.error || q.status));

  const s = await fetch(`${JUP}/swap`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      quoteResponse: quote, userPublicKey: wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto",
    }),
  });
  const sw = await s.json();
  if (!s.ok || !sw.swapTransaction) throw new Error("Jupiter swap: " + (sw.error || s.status));

  const tx = VersionedTransaction.deserialize(Buffer.from(sw.swapTransaction, "base64"));
  tx.sign([wallet]);
  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  const latest = await conn.getLatestBlockhash();
  const conf = await conn.confirmTransaction({ signature, ...latest }, "confirmed");
  if (conf.value.err) throw new Error("Transaction failed: " + JSON.stringify(conf.value.err) + " " + signature);

  return {
    signature,
    inAmount: Number(quote.inAmount) / 10 ** inDecimals,
    outAmount: Number(quote.outAmount) / 10 ** outDecimals,
  };
}

// Spend up to `usd` worth of quote token (e.g. USDC) to buy base token.
async function buy(baseMint, quoteMint, usd, slippageBps) {
  const [b, q] = await Promise.all([balance(baseMint), balance(quoteMint)]);
  let spendRaw = BigInt(Math.floor(usd * 10 ** q.decimals));
  if (quoteMint === SOL_MINT) spendRaw -= BigInt(Math.floor(SOL_FEE_RESERVE * LAMPORTS_PER_SOL));
  if (spendRaw > q.raw) spendRaw = q.raw;
  if (spendRaw <= 0n) throw new Error("باڵانسی پێویست لە جزدانەکەدا نییە");
  return swap(quoteMint, baseMint, spendRaw, slippageBps, q.decimals, b.decimals);
}

// Sell `amount` (UI units) of base token back to quote token. Never sells more than the wallet has.
async function sell(baseMint, quoteMint, amount, slippageBps) {
  const [b, q] = await Promise.all([balance(baseMint), balance(quoteMint)]);
  let raw = BigInt(Math.floor(amount * 10 ** b.decimals));
  let max = b.raw;
  if (baseMint === SOL_MINT) max -= BigInt(Math.floor(SOL_FEE_RESERVE * LAMPORTS_PER_SOL));
  if (raw > max) raw = max;
  if (raw <= 0n) throw new Error("هیچ تۆکێنێک بۆ فرۆشتن نییە");
  return swap(baseMint, quoteMint, raw, slippageBps, b.decimals, q.decimals);
}

// Quote-only safety check (no transaction): buy `usd` of the coin, then sell it straight back.
// Returns the % lost on the round trip. Honeypots / huge sell taxes show up as a big loss or a failed quote.
async function roundTripLossPct(baseMint, quoteMint, usd, slippageBps) {
  const q = await balance(quoteMint);
  const inRaw = BigInt(Math.floor(usd * 10 ** q.decimals));
  const quote = async (a, b, amt) => {
    const r = await fetch(`${JUP}/quote?inputMint=${a}&outputMint=${b}&amount=${amt}&slippageBps=${slippageBps}`, { signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    if (!r.ok || j.error || !j.outAmount) throw new Error("No route — ئەم کۆینە ناتوانرێت swap بکرێت");
    return BigInt(j.outAmount);
  };
  const got = await quote(quoteMint, baseMint, inRaw);
  const back = await quote(baseMint, quoteMint, got);
  return (1 - Number(back) / Number(inRaw)) * 100;
}

// Fast pump.fun trading through PumpPortal's Local Transaction API (https://pumpportal.fun, 0.5% fee).
// PumpPortal builds the transaction; it is signed HERE with your key and sent through your own RPC.
// action "buy": amount = SOL to spend.  action "sell": amount = "100%" (sell everything).
async function pumpTrade(action, mint, amount, slippagePct, priorityFeeSol) {
  const r = await fetch("https://pumpportal.fun/api/trade-local", {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({
      publicKey: wallet.publicKey.toBase58(), action, mint, amount,
      denominatedInSol: action === "buy" ? "true" : "false",
      slippage: slippagePct, priorityFee: priorityFeeSol, pool: "auto",
    }),
  });
  if (r.status !== 200) throw new Error("PumpPortal: " + (await r.text()).slice(0, 200));
  const tx = VersionedTransaction.deserialize(new Uint8Array(await r.arrayBuffer()));
  tx.sign([wallet]);
  const latest = await conn.getLatestBlockhash();
  const signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  const conf = await conn.confirmTransaction({ signature, ...latest }, "confirmed");
  if (conf.value.err) throw new Error("Transaction failed: " + JSON.stringify(conf.value.err) + " " + signature);
  return signature;
}

// Every coin bought opens a token account that locks ~0.002 SOL of rent. Once it is empty, close it and
// get that SOL back. Only accounts holding exactly 0 tokens are touched, so no token is ever burned.
const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
async function closeEmptyTokenAccounts(onlyMint) {
  const empty = [];
  for (const pid of TOKEN_PROGRAMS) {
    const res = await conn.getParsedTokenAccountsByOwner(wallet.publicKey, { programId: new PublicKey(pid) });
    for (const a of res.value) {
      const info = a.account.data.parsed.info;
      if (info.tokenAmount.amount !== "0") continue;
      if (onlyMint && info.mint !== onlyMint) continue;
      empty.push({ pubkey: a.pubkey, programId: new PublicKey(pid), lamports: a.account.lamports });
    }
  }
  let closed = 0, sol = 0;
  for (let i = 0; i < empty.length; i += 10) {
    const batch = empty.slice(i, i + 10);
    const tx = new Transaction().add(...batch.map((c) => new TransactionInstruction({
      programId: c.programId, data: Buffer.from([9]), // CloseAccount
      keys: [
        { pubkey: c.pubkey, isSigner: false, isWritable: true },
        { pubkey: wallet.publicKey, isSigner: false, isWritable: true },
        { pubkey: wallet.publicKey, isSigner: true, isWritable: false },
      ],
    })));
    await sendAndConfirmTransaction(conn, tx, [wallet], { commitment: "confirmed" });
    closed += batch.length; sol += batch.reduce((a, c) => a + c.lamports, 0) / 1e9;
  }
  return { closed, sol };
}

async function tokenBalance(mint) { const b = await balance(mint); return Number(b.raw) / 10 ** b.decimals; }
async function solBalance() { const b = await balance(SOL_MINT); return Number(b.raw) / 1e9; }

module.exports = { init, available, info, balances, buy, sell, roundTripLossPct, pumpTrade, tokenBalance, solBalance, closeEmptyTokenAccounts, setKey, removeKey, SOL_MINT, get RPC_URL() { return rpcUrl(); } };
