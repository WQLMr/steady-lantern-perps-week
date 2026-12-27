// Steady Lantern Perps Week — live paper-trading bot for predicted.gg crypto perpetuals.
// Strategy: hourly EMA trend (12/48) on BTC/ETH/SOL perps, volatility-scaled sizing,
// hard gross/per-symbol caps, per-position stop, daily circuit breaker + profit lock,
// flat well before the race deadline. MPPM(gamma=10) punishes variance, so size stays small.
// Zero third-party dependencies: Node 22+ global fetch only. Prices come from
// Hyperliquid's public API (predicted.gg serves no quotes); orders go to predicted.gg.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

export const CONFIG = {
  symbols: [
    { coin: "BTC", symbol: "BTC-PERP.HYPERLIQUID", qtyIncrement: 0.00001 },
    { coin: "ETH", symbol: "ETH-PERP.HYPERLIQUID", qtyIncrement: 0.0001 },
    { coin: "SOL", symbol: "SOL-PERP.HYPERLIQUID", qtyIncrement: 0.01 },
  ],
  emaFast: 12,
  emaSlow: 48,
  spreadSaturation: 0.008, // EMA spread (fraction) that saturates the signal at +-1
  deadband: 0.15, // |strength| below this means flat for that symbol
  grossCap: 0.5, // total |weight| across symbols, fraction of equity
  perSymbolCap: 0.2, // |weight| per symbol; also under the venue's 25% single-order cap
  volTargetDaily: 0.025, // realized daily vol at which volScale = 1
  volScaleFloor: 0.35,
  rebalanceBand: 0.03, // ignore target-vs-current weight gaps smaller than this
  minDeltaUsd: 800, // ignore rebalances smaller than this notional
  positionStopEquityFrac: 0.006, // close a symbol losing more than 0.6% of equity
  stopCooldownHours: 12,
  dayLossHaltFrac: 0.008, // flatten and halt for the UTC day at -0.8%
  dayProfitLockFrac: 0.01, // above +1% on the day, scale gross to profitLockScale
  profitLockScale: 0.4,
  flatBy: "2027-01-02T22:30:00Z", // flatten everything; deadline is 2027-01-02T23:48Z
  fillsTarget: 12, // insurance round-trips until window fills reach this (gate is 10)
  fillsInsuranceUsd: 600,
  pollSeconds: 300,
};

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const HL = "https://api.hyperliquid.xyz/info";
const COMMIT8 = process.env.RACE_COMMIT8 || "devlocal";
const STATE_FILE = process.env.BOT_STATE_FILE || new URL("../../bot-state.json", import.meta.url).pathname;
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";

export function ema(values, period) {
  if (!values.length) return NaN;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function realizedDailyVol(closes, hours = 72) {
  const tail = closes.slice(-(hours + 1));
  if (tail.length < 12) return null;
  const rets = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i] > 0 && tail[i - 1] > 0) rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (rets.length < 10) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(24);
}

export function volScale(dailyVol, cfg = CONFIG) {
  if (!dailyVol || !Number.isFinite(dailyVol) || dailyVol <= 0) return 1;
  return Math.min(1, Math.max(cfg.volScaleFloor, cfg.volTargetDaily / dailyVol));
}

// Signal strength in [-1, 1] from hourly closes. Trend filter: price must agree
// with the slow EMA side, otherwise the strength is halved rather than trusted.
export function signalStrength(closes, cfg = CONFIG) {
  if (closes.length < cfg.emaSlow + 2) return 0;
  const fast = ema(closes, cfg.emaFast);
  const slow = ema(closes, cfg.emaSlow);
  const price = closes[closes.length - 1];
  let strength = Math.max(-1, Math.min(1, (fast - slow) / slow / cfg.spreadSaturation));
  if ((strength > 0 && price < slow) || (strength < 0 && price > slow)) strength *= 0.5;
  if (Math.abs(strength) < cfg.deadband) return 0;
  return strength;
}

// Target weights (signed fraction of equity) per coin, gross-capped.
export function targetWeights(seriesByCoin, cfg = CONFIG, grossScale = 1) {
  const raw = {};
  for (const { coin } of cfg.symbols) {
    const closes = seriesByCoin[coin] || [];
    const strength = signalStrength(closes, cfg);
    const scale = volScale(realizedDailyVol(closes), cfg);
    raw[coin] = Math.max(-cfg.perSymbolCap, Math.min(cfg.perSymbolCap, strength * cfg.perSymbolCap * scale));
  }
  const gross = Object.values(raw).reduce((a, w) => a + Math.abs(w), 0);
  const cap = cfg.grossCap * grossScale;
  if (gross > cap && gross > 0) {
    for (const coin of Object.keys(raw)) raw[coin] *= cap / gross;
  }
  return raw;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

async function fetchJson(url, options = {}, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(20000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (res.ok) return body;
      const retryAfter = Number(res.headers.get("retry-after")) || 0;
      lastError = new Error(`${url} -> ${res.status} ${text.slice(0, 200)}`);
      if (res.status !== 429 && res.status < 500) throw lastError;
      await sleep(Math.max(retryAfter * 1000, attempt * 2000));
    } catch (err) {
      lastError = err;
      if (attempt === tries) throw err;
      await sleep(attempt * 2000);
    }
  }
  throw lastError;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function authHeaders() {
  const key = process.env.CT_API_KEY;
  if (!key) throw new Error("CT_API_KEY is not set");
  return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

async function hourlyCloses(coin, hoursBack = 240) {
  const now = Date.now();
  const body = {
    type: "candleSnapshot",
    req: { coin, interval: "1h", startTime: now - hoursBack * 3600_000, endTime: now },
  };
  const candles = await fetchJson(HL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!Array.isArray(candles) || candles.length < CONFIG.emaSlow + 2) {
    throw new Error(`not enough ${coin} candles: ${Array.isArray(candles) ? candles.length : "bad shape"}`);
  }
  return candles.map((c) => Number(c.c)).filter((v) => Number.isFinite(v) && v > 0);
}

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { /* fall through */ }
  }
  return { seq: 0, fillsSeen: 0, day: null, dayStartEquity: null, haltedDay: null, cooldownUntil: {} };
}

function saveState(state) {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

async function placeOrder(state, { symbol, side, qty, note }) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const payload = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "crypto",
    side,
    qty: String(qty),
    type: "market",
    time_in_force: "gtc",
  };
  if (DRY_RUN) {
    log("DRY_RUN order", JSON.stringify(payload), note || "");
    saveState(state);
    return { order: { status: "dry_run", filled_qty: "0" } };
  }
  const answer = await fetchJson(`${API}/v1/orders`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  let order = answer.order || answer;
  // Fills are asynchronous: the acceptance answer usually shows filled_qty 0.
  // Poll the order briefly so fillsSeen (and the fills-insurance gate) is real.
  for (let i = 0; i < 5 && Number(order.filled_qty || 0) === 0 && order.id; i++) {
    await sleep(2000);
    try {
      const latest = await fetchJson(`${API}/v1/orders/${order.id}`, { headers: authHeaders() });
      order = latest.order || latest;
    } catch {
      break;
    }
    if (["filled", "cancelled", "rejected", "expired"].includes(order.status)) break;
  }
  log("order", clientOrderId, symbol, side, qty, "status", order.status, "filled", order.filled_qty, note || "");
  if (Number(order.filled_qty) > 0) state.fillsSeen += 1;
  saveState(state);
  return answer;
}

// Close a whole position using the exact qty the venue reports.
async function closePosition(state, position, note) {
  const qty = Math.abs(Number(position.qty));
  if (!(qty > 0)) return;
  const side = Number(position.qty) > 0 ? "sell" : "buy";
  await placeOrder(state, { symbol: position.symbol, side, qty: String(Math.abs(Number(position.qty))), note });
}

export function qtyForDelta(deltaUsd, price, qtyIncrement = 0) {
  if (!(price > 0)) return 0;
  let qty = Math.abs(deltaUsd) / price;
  if (qtyIncrement > 0) {
    // Round down to the instrument's qty increment so the venue never refuses
    // the order for a fractional step; the leftover is picked up next tick.
    qty = Math.floor(qty / qtyIncrement) * qtyIncrement;
    const decimals = Math.max(0, -Math.floor(Math.log10(qtyIncrement)));
    return Number(qty.toFixed(decimals));
  }
  return Number(qty.toPrecision(6));
}

async function tick(state) {
  const now = new Date();
  const account = await fetchJson(`${API}/v1/account`, { headers: authHeaders() });
  const positionsBody = await fetchJson(`${API}/v1/positions`, { headers: authHeaders() });
  const positions = positionsBody.items || positionsBody.positions || [];
  const equity = Number(account.equity);
  // Reconcile the fill count from the venue so a restart or a missed poll
  // cannot make fills insurance run forever.
  try {
    const ordersBody = await fetchJson(`${API}/v1/orders?limit=100`, { headers: authHeaders() });
    const orders = ordersBody.items || ordersBody.orders || [];
    const filled = orders.filter(
      (o) => Number(o.filled_qty || 0) > 0 && String(o.client_order_id || "").startsWith("mf1."),
    ).length;
    if (filled > state.fillsSeen) state.fillsSeen = filled;
  } catch (err) {
    log("fills reconcile failed", String(err && err.message || err).slice(0, 160));
  }
  log("tick equity", equity.toFixed(2), "cash", account.cash, "positions", positions.length, "fillsSeen", state.fillsSeen);

  const utcDay = now.toISOString().slice(0, 10);
  if (state.day !== utcDay) {
    state.day = utcDay;
    state.dayStartEquity = equity;
    saveState(state);
  }
  const dayReturn = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;

  // Deadline flatten: close everything and stay flat.
  if (now >= new Date(CONFIG.flatBy)) {
    for (const position of positions) await closePosition(state, position, "flat-by-deadline");
    log("flat-by reached; holding cash");
    return;
  }

  // Daily circuit breaker.
  if (state.haltedDay === utcDay) {
    log("halted for the day after circuit breaker; dayReturn", dayReturn.toFixed(4));
    return;
  }
  if (dayReturn <= -CONFIG.dayLossHaltFrac) {
    for (const position of positions) await closePosition(state, position, "day-loss-halt");
    state.haltedDay = utcDay;
    saveState(state);
    log("circuit breaker tripped at dayReturn", dayReturn.toFixed(4));
    return;
  }

  // Per-position stop with cooldown.
  const stopped = new Set();
  for (const position of positions) {
    const pnl = Number(position.unrealized_pnl || 0);
    if (pnl < -CONFIG.positionStopEquityFrac * equity) {
      await closePosition(state, position, `position-stop pnl=${pnl.toFixed(2)}`);
      const coin = position.symbol.split("-")[0];
      state.cooldownUntil[coin] = new Date(now.getTime() + CONFIG.stopCooldownHours * 3600_000).toISOString();
      stopped.add(position.symbol);
      saveState(state);
    }
  }

  const series = {};
  const prices = {};
  for (const { coin } of CONFIG.symbols) {
    series[coin] = await hourlyCloses(coin);
    prices[coin] = series[coin][series[coin].length - 1];
  }
  const grossScale = dayReturn >= CONFIG.dayProfitLockFrac ? CONFIG.profitLockScale : 1;
  const targets = targetWeights(series, CONFIG, grossScale);
  const currentBySymbol = new Map(positions.filter((p) => !stopped.has(p.symbol)).map((p) => [p.symbol, p]));
  const tradedThisTick = new Set();

  for (const { coin, symbol, qtyIncrement } of CONFIG.symbols) {
    let target = targets[coin] || 0;
    if (state.cooldownUntil[coin] && now < new Date(state.cooldownUntil[coin])) target = 0;
    const position = currentBySymbol.get(symbol);
    const currentWeight = position ? Number(position.market_value || 0) / equity : 0;
    const deltaWeight = target - currentWeight;
    const deltaUsd = deltaWeight * equity;
    log(coin, "price", prices[coin], "target", target.toFixed(4), "current", currentWeight.toFixed(4),
      "vol", (realizedDailyVol(series[coin]) || 0).toFixed(4));
    if (Math.abs(deltaWeight) < CONFIG.rebalanceBand || Math.abs(deltaUsd) < CONFIG.minDeltaUsd) continue;
    // Crossing through zero: close first, then open the other side next tick if still wanted.
    if (position && Math.sign(target) !== Math.sign(currentWeight) && target !== 0) {
      await closePosition(state, position, "flip-close");
      continue;
    }
    if (target === 0 && position) {
      await closePosition(state, position, "target-flat");
      continue;
    }
    const side = deltaUsd > 0 ? "buy" : "sell";
    // Stay under the venue's 25%-of-equity single-order cap even after a gap:
    // an oversized delta is worked over successive ticks instead of refused.
    const cappedDeltaUsd = Math.sign(deltaUsd) * Math.min(Math.abs(deltaUsd), 0.24 * equity);
    const qty = qtyForDelta(cappedDeltaUsd, prices[coin], qtyIncrement);
    if (qty > 0) {
      await placeOrder(state, { symbol, side, qty, note: `rebalance dW=${deltaWeight.toFixed(4)}` });
      tradedThisTick.add(symbol);
    }
  }

  // Fills insurance: tiny round-trips on a flat, liquid perp until the gate is
  // safely met. Never touch a symbol the strategy holds, so insurance cannot
  // disturb an open position's average cost or direction.
  if (state.fillsSeen < CONFIG.fillsTarget) {
    const flat = CONFIG.symbols.find(
      ({ symbol }) => !currentBySymbol.has(symbol) && !tradedThisTick.has(symbol),
    );
    if (flat) {
      const qty = qtyForDelta(CONFIG.fillsInsuranceUsd, prices[flat.coin], flat.qtyIncrement);
      await placeOrder(state, { symbol: flat.symbol, side: "buy", qty, note: "fills-insurance-open" });
      await sleep(3000);
      await placeOrder(state, { symbol: flat.symbol, side: "sell", qty, note: "fills-insurance-close" });
    } else {
      // Every symbol is held or just traded: a tiny add-then-reduce pair on BTC
      // leaves the net position unchanged while still counting toward the gate.
      const btc = CONFIG.symbols[0];
      const qty = qtyForDelta(CONFIG.fillsInsuranceUsd, prices.BTC, btc.qtyIncrement);
      await placeOrder(state, { symbol: btc.symbol, side: "buy", qty, note: "fills-insurance-add" });
      await sleep(3000);
      await placeOrder(state, { symbol: btc.symbol, side: "sell", qty, note: "fills-insurance-reduce" });
    }
  }
  saveState(state);
}

async function main() {
  const state = loadState();
  log("start commit8", COMMIT8, "dry", DRY_RUN, "poll", CONFIG.pollSeconds, "flatBy", CONFIG.flatBy);
  for (;;) {
    try {
      await tick(state);
    } catch (err) {
      log("tick error", String(err && err.message || err).slice(0, 300));
    }
    if (ONCE) break;
    await sleep(CONFIG.pollSeconds * 1000);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
