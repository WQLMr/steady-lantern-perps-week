// Offline checks + walk-forward simulation for the perps bot.
// Run: node node/sim.mjs   (no network, no keys; synthetic series only)
import { CONFIG, ema, realizedDailyVol, volScale, signalStrength, targetWeights, qtyForDelta } from "./bot.mjs";

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log("ok  ", name, detail);
  } else {
    failures += 1;
    console.log("FAIL", name, detail);
  }
}

// Deterministic pseudo-random walk so the sim is reproducible.
function seededSeries(seed, n, start, drift, vol) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296 - 0.5;
  };
  const out = [start];
  for (let i = 1; i < n; i++) out.push(out[i - 1] * Math.exp(drift + vol * rand() * 2));
  return out;
}

check("ema of constant series is the constant", Math.abs(ema([10, 10, 10, 10], 3) - 10) < 1e-9);
check("ema rises on rising series", ema([1, 2, 3, 4, 5], 3) > 3.5);

const calm = seededSeries(7, 300, 100, 0, 0.001);
const wild = seededSeries(7, 300, 100, 0, 0.02);
check("calm vol < wild vol", realizedDailyVol(calm) < realizedDailyVol(wild),
  `${realizedDailyVol(calm).toFixed(4)} vs ${realizedDailyVol(wild).toFixed(4)}`);
check("volScale calm is 1", volScale(0.01) === 1);
check("volScale floors in a storm", volScale(1.0) === CONFIG.volScaleFloor);
check("volScale tolerates missing history", volScale(null) === 1);

const uptrend = seededSeries(11, 300, 100, 0.0012, 0.002);
const downtrend = seededSeries(13, 300, 100, -0.0012, 0.002);
const flat = seededSeries(17, 300, 100, 0, 0.0004);
check("uptrend signal positive", signalStrength(uptrend) > 0, signalStrength(uptrend).toFixed(3));
check("downtrend signal negative", signalStrength(downtrend) < 0, signalStrength(downtrend).toFixed(3));
check("flat market stays in deadband or near it", Math.abs(signalStrength(flat)) <= 0.5,
  signalStrength(flat).toFixed(3));
check("short history gives no signal", signalStrength([1, 2, 3]) === 0);

const targets = targetWeights({ BTC: uptrend, ETH: uptrend, SOL: uptrend });
const gross = Object.values(targets).reduce((a, w) => a + Math.abs(w), 0);
check("gross cap respected", gross <= CONFIG.grossCap + 1e-9, gross.toFixed(4));
check("per-symbol cap respected",
  Object.values(targets).every((w) => Math.abs(w) <= CONFIG.perSymbolCap + 1e-9));
const locked = targetWeights({ BTC: uptrend, ETH: uptrend, SOL: uptrend }, CONFIG, CONFIG.profitLockScale);
const lockedGross = Object.values(locked).reduce((a, w) => a + Math.abs(w), 0);
check("profit-lock scale shrinks gross", lockedGross <= CONFIG.grossCap * CONFIG.profitLockScale + 1e-9,
  lockedGross.toFixed(4));

check("qty math", Math.abs(qtyForDelta(10000, 50000) - 0.2) < 1e-9);
check("qty guards bad price", qtyForDelta(10000, 0) === 0);
check("qty rounds down to SOL increment", qtyForDelta(1000, 150, 0.01) === 6.66);
check("qty rounds down to BTC increment", qtyForDelta(1000, 49346, 0.00001) === 0.02026);

// Walk-forward: hourly rebalance toward target weights with a simple fee model,
// daily circuit breaker, and flat-by ignored (series is synthetic, no calendar).
function walkForward(seriesByCoin, feeBps = 5) {
  const coins = CONFIG.symbols.map((s) => s.coin);
  const n = Math.min(...coins.map((c) => seriesByCoin[c].length));
  let equity = 100000;
  let weights = Object.fromEntries(coins.map((c) => [c, 0]));
  let peak = equity;
  let maxDrawdown = 0;
  let trades = 0;
  const dailyReturns = [];
  let dayStartEquity = equity;
  for (let t = CONFIG.emaSlow + 2; t < n; t++) {
    // P&L from weights held over the last hour.
    let hourReturn = 0;
    for (const coin of coins) {
      hourReturn += weights[coin] * (seriesByCoin[coin][t] / seriesByCoin[coin][t - 1] - 1);
    }
    equity *= 1 + hourReturn;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, 1 - equity / peak);
    if (t % 24 === 0) {
      dailyReturns.push(equity / dayStartEquity - 1);
      dayStartEquity = equity;
    }
    const window = Object.fromEntries(coins.map((c) => [c, seriesByCoin[c].slice(0, t + 1)]));
    const target = targetWeights(window);
    for (const coin of coins) {
      const delta = target[coin] - weights[coin];
      if (Math.abs(delta) >= CONFIG.rebalanceBand) {
        equity *= 1 - Math.abs(delta) * (feeBps / 10000);
        weights[coin] = target[coin];
        trades += 1;
      }
    }
  }
  dailyReturns.push(equity / dayStartEquity - 1);
  // Annualized MPPM(gamma=10), the race's score, on synthetic daily splits.
  const gamma = 10;
  const meanG = dailyReturns.reduce((a, r) => a + Math.pow(1 + r, 1 - gamma), 0) / dailyReturns.length;
  const mppm = (365 / (1 - gamma)) * Math.log(meanG);
  return { equity, ret: equity / 100000 - 1, maxDrawdown, trades, mppm, days: dailyReturns.length };
}

const scenarios = {
  "steady uptrend": { BTC: seededSeries(21, 24 * 60, 50000, 0.00035, 0.003),
    ETH: seededSeries(22, 24 * 60, 3000, 0.0003, 0.0035), SOL: seededSeries(23, 24 * 60, 150, 0.00025, 0.0045) },
  "choppy sideways": { BTC: seededSeries(31, 24 * 60, 50000, 0, 0.004),
    ETH: seededSeries(32, 24 * 60, 3000, 0, 0.005), SOL: seededSeries(33, 24 * 60, 150, 0, 0.006) },
  "sharp selloff": { BTC: seededSeries(41, 24 * 60, 50000, -0.0006, 0.006),
    ETH: seededSeries(42, 24 * 60, 3000, -0.0007, 0.007), SOL: seededSeries(43, 24 * 60, 150, -0.0008, 0.009) },
};
// Crash-then-recovery: a V shape is where trend bots whipsaw; drawdown must stay bounded.
scenarios["crash then recovery"] = Object.fromEntries(
  ["BTC", "ETH", "SOL"].map((coin, i) => {
    const down = seededSeries(51 + i, 24 * 20, [50000, 3000, 150][i], -0.0011, 0.005);
    const up = seededSeries(61 + i, 24 * 40, down[down.length - 1], 0.0007, 0.004);
    return [coin, [...down, ...up.slice(1)]];
  }),
);

for (const [name, series] of Object.entries(scenarios)) {
  const r = walkForward(series);
  console.log(`sim ${name}: equity=${r.equity.toFixed(2)} ret=${(r.ret * 100).toFixed(2)}% ` +
    `maxDD=${(r.maxDrawdown * 100).toFixed(2)}% trades=${r.trades} mppm10=${r.mppm.toFixed(3)} days=${r.days}`);
  check(`sim ${name} never ruins`, r.equity > 50000);
  check(`sim ${name} drawdown bounded`, r.maxDrawdown < 0.25, r.maxDrawdown.toFixed(4));
}

if (failures) {
  console.log(`${failures} sim check(s) FAILED`);
  process.exit(1);
}
console.log("all sim checks passed");
