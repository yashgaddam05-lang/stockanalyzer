/**
 * Portfolio Simulator: Monte Carlo of 10-year outcomes for a mix of stocks.
 *
 * Each stock has four 10-year growth scenarios (bear / base / bull / moon) with odds.
 * In every simulated future, each stock draws one scenario through a shared market
 * factor, a sector factor and its own noise (so stocks in a crash tend to land in
 * their bear case together), then gets year-to-year swings sized by its volatility.
 *
 * Two modes:
 * - optimistic: swings shrink 15% a year (companies mature), modest market linkage.
 * - stress: what if the odds are too generous? 10 points of probability move from the bull and
 *   moon cases to the bear case, and every stock is tied harder to the market (crashes hit together).
 *
 * Pure functions, no DOM: runs inside a Web Worker (portfolio-sim.worker.ts).
 */

/** [annual growth over the horizon, probability] */
export type Regime = [number, number];

export interface SimStock {
  ticker: string;
  name: string;
  sector: string;
  /** Annualised volatility of year-to-year swings. */
  vol: number;
  /** Loading on the shared market factor (0-1). */
  mkt: number;
  /** Loading on the sector factor (0-1). */
  sec: number;
  /** Bear, base, bull, moon. Probabilities sum to 1. */
  regimes: Regime[];
}

export const ASSUMPTIONS_UPDATED = '2026-11-28';

const S = (ticker: string, name: string, sector: string, vol: number, mkt: number, sec: number, regimes: Regime[]): SimStock => ({
  ticker,
  name,
  sector,
  vol,
  mkt,
  sec,
  regimes,
});

export const UNIVERSE: SimStock[] = [
  S('MSFT', 'Microsoft', 'tech', 0.25, 0.55, 0.4, [[0.02, 0.2], [0.09, 0.5], [0.14, 0.25], [0.18, 0.05]]),
  S('NVDA', 'Nvidia', 'tech', 0.42, 0.5, 0.5, [[-0.03, 0.27], [0.1, 0.45], [0.18, 0.23], [0.25, 0.05]]),
  S('TSM', 'Taiwan Semiconductor', 'tech', 0.35, 0.55, 0.45, [[-0.02, 0.2], [0.1, 0.45], [0.16, 0.28], [0.21, 0.07]]),
  S('AVGO', 'Broadcom', 'tech', 0.38, 0.55, 0.5, [[-0.02, 0.22], [0.1, 0.45], [0.17, 0.27], [0.23, 0.06]]),
  S('GOOGL', 'Alphabet', 'tech', 0.3, 0.55, 0.4, [[0.01, 0.2], [0.09, 0.48], [0.14, 0.27], [0.18, 0.05]]),
  S('AMZN', 'Amazon', 'tech', 0.3, 0.55, 0.4, [[0.01, 0.2], [0.09, 0.48], [0.14, 0.27], [0.18, 0.05]]),
  S('META', 'Meta Platforms', 'tech', 0.38, 0.55, 0.4, [[-0.01, 0.22], [0.09, 0.45], [0.15, 0.27], [0.2, 0.06]]),
  S('AMD', 'AMD', 'tech', 0.5, 0.55, 0.5, [[-0.05, 0.25], [0.09, 0.42], [0.17, 0.26], [0.25, 0.07]]),
  S('MRVL', 'Marvell', 'tech', 0.55, 0.55, 0.5, [[-0.06, 0.28], [0.08, 0.4], [0.18, 0.25], [0.27, 0.07]]),
  S('MU', 'Micron', 'tech', 0.5, 0.55, 0.5, [[-0.06, 0.28], [0.07, 0.42], [0.16, 0.24], [0.24, 0.06]]),
  S('ANET', 'Arista Networks', 'tech', 0.45, 0.55, 0.45, [[-0.02, 0.2], [0.1, 0.45], [0.16, 0.28], [0.22, 0.07]]),
  S('ORCL', 'Oracle', 'tech', 0.45, 0.5, 0.45, [[-0.05, 0.25], [0.08, 0.45], [0.15, 0.25], [0.22, 0.05]]),
  S('RDDT', 'Reddit', 'tech', 0.55, 0.5, 0.4, [[-0.08, 0.3], [0.09, 0.4], [0.2, 0.24], [0.3, 0.06]]),
  S('PLTR', 'Palantir', 'tech', 0.6, 0.5, 0.4, [[-0.12, 0.3], [0.05, 0.35], [0.18, 0.25], [0.3, 0.1]]),
  S('APP', 'AppLovin', 'tech', 0.7, 0.45, 0.35, [[-0.15, 0.3], [0.05, 0.3], [0.2, 0.28], [0.35, 0.12]]),
  S('IONQ', 'IonQ', 'tech', 0.8, 0.45, 0.4, [[-0.2, 0.35], [0.03, 0.32], [0.2, 0.24], [0.38, 0.09]]),
  S('LLY', 'Eli Lilly', 'health', 0.3, 0.35, 0.3, [[-0.02, 0.2], [0.09, 0.45], [0.15, 0.28], [0.2, 0.07]]),
  S('HIMS', 'Hims & Hers', 'health', 0.8, 0.35, 0.3, [[-0.2, 0.35], [0.03, 0.3], [0.2, 0.25], [0.38, 0.1]]),
  S('ALNY', 'Alnylam', 'biotech', 0.45, 0.35, 0.45, [[-0.08, 0.28], [0.06, 0.38], [0.14, 0.26], [0.22, 0.08]]),
  S('INSM', 'Insmed', 'biotech', 0.6, 0.3, 0.45, [[-0.12, 0.25], [0.07, 0.38], [0.18, 0.27], [0.3, 0.1]]),
  S('CRSP', 'CRISPR Therapeutics', 'biotech', 0.7, 0.35, 0.45, [[-0.2, 0.35], [0, 0.25], [0.15, 0.25], [0.32, 0.15]]),
  S('ASTS', 'AST SpaceMobile', 'space', 0.95, 0.4, 0.35, [[-0.3, 0.45], [0, 0.2], [0.25, 0.23], [0.45, 0.12]]),
  S('RKLB', 'Rocket Lab', 'space', 0.75, 0.4, 0.35, [[-0.2, 0.37], [0.03, 0.25], [0.2, 0.27], [0.35, 0.11]]),
  S('SPCX', 'SpaceX', 'space', 0.5, 0.45, 0.35, [[-0.08, 0.25], [0.08, 0.4], [0.16, 0.28], [0.24, 0.07]]),
  S('OKLO', 'Oklo', 'nuclear', 0.9, 0.35, 0.45, [[-0.3, 0.45], [0, 0.2], [0.22, 0.23], [0.42, 0.12]]),
  S('CCJ', 'Cameco', 'nuclear', 0.4, 0.35, 0.45, [[-0.05, 0.2], [0.07, 0.45], [0.14, 0.28], [0.2, 0.07]]),
  S('VRT', 'Vertiv', 'industrial', 0.5, 0.45, 0.45, [[-0.04, 0.25], [0.09, 0.42], [0.17, 0.26], [0.24, 0.07]]),
  S('KTOS', 'Kratos Defense', 'defense', 0.55, 0.35, 0.45, [[-0.06, 0.25], [0.07, 0.4], [0.17, 0.27], [0.28, 0.08]]),
  S('NU', 'Nu Holdings', 'latam', 0.45, 0.4, 0.5, [[-0.05, 0.22], [0.09, 0.4], [0.18, 0.29], [0.26, 0.09]]),
  S('NEM', 'Newmont', 'gold', 0.35, 0.15, 0.5, [[-0.03, 0.25], [0.05, 0.45], [0.1, 0.25], [0.15, 0.05]]),
];

export const TICKERS = UNIVERSE.map((s) => s.ticker);

/** Weights in whole percent, keyed by ticker. */
export type Weights = Record<string, number>;

export const PRESETS: { id: string; label: string; detail: string; weights: Weights }[] = [
  {
    id: 'best10',
    label: 'Best 10-stock mix',
    detail: 'Highest top 10% with the bottom 10% above the start (optimistic model)',
    weights: { ASTS: 25, OKLO: 15, HIMS: 10, INSM: 10, APP: 10, IONQ: 10, KTOS: 5, NU: 5, RKLB: 5, CRSP: 5 },
  },
  {
    id: 'best7',
    label: 'Best 7-stock mix',
    detail: 'Keeps TSM and Eli Lilly as anchors',
    weights: { TSM: 20, ASTS: 20, HIMS: 15, LLY: 15, OKLO: 15, RKLB: 10, APP: 5 },
  },
  {
    id: 'megacap',
    label: 'Megacap core',
    detail: 'Large, profitable leaders only',
    weights: { MSFT: 20, NVDA: 20, GOOGL: 20, AMZN: 20, TSM: 20 },
  },
];

export type SimMode = 'optimistic' | 'stress';

export interface SimStats {
  p10: number;
  p50: number;
  p90: number;
  /** Share of futures that end below the money put in. */
  loss: number;
  /** Share of futures that end at 10x the money put in or more. */
  tenX: number;
  paths: number;
  /** Money put in by the end: start + deposits. Values above are in the same unit. */
  invested: number;
}

export interface FanPoint {
  year: number;
  p10: number;
  p50: number;
  p90: number;
  /** Money put in up to this year. */
  invested: number;
}

// ---------- randomness (seeded, so runs are reproducible) ----------

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normals(rand: () => number, n: number): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 2) {
    const u = rand() || 1e-12;
    const v = rand();
    const r = Math.sqrt(-2 * Math.log(u));
    out[i] = r * Math.cos(2 * Math.PI * v);
    if (i + 1 < n) out[i + 1] = r * Math.sin(2 * Math.PI * v);
  }
  return out;
}

/** Standard normal CDF (Abramowitz-Stegun 7.1.26, error < 1.5e-7). */
function ncdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

function loadings(s: SimStock, mode: SimMode): [number, number, number] {
  let a = s.mkt;
  let b = s.sec;
  if (mode === 'stress') {
    a += 0.2;
    const tot = a * a + b * b;
    if (tot > 0.95) {
      const k = Math.sqrt(0.95 / tot);
      a *= k;
      b *= k;
    }
  }
  return [a, b, Math.sqrt(Math.max(1 - a * a - b * b, 0))];
}

/** Stress mode: move 10 points of odds from bull + moon (pro rata) to bear. */
export const STRESS_SHIFT = 0.1;

export function regimesFor(stock: SimStock, mode: SimMode): Regime[] {
  if (mode !== 'stress') return stock.regimes;
  const [bear, base, bull, moon] = stock.regimes;
  const up = bull[1] + moon[1];
  const take = Math.min(STRESS_SHIFT, up);
  return [
    [bear[0], bear[1] + take],
    base,
    [bull[0], bull[1] - (take * bull[1]) / up],
    [moon[0], moon[1] - (take * moon[1]) / up],
  ];
}

export interface SimOutput {
  /** Per stock (UNIVERSE order): ending value of $1 in each future. */
  end: Float32Array[];
  /** When weights were given: portfolio value of $1 at each year 0..Y, per future. */
  yearly?: Float32Array[];
}

/**
 * Simulate N futures over Y years. `weights` are fractions in UNIVERSE order;
 * pass them to also get the portfolio's year-by-year path.
 */
export function simulate(seed: number, N: number, Y: number, mode: SimMode, weights?: Float64Array): SimOutput {
  const rand = mulberry32(seed);
  const sectors = [...new Set(UNIVERSE.map((s) => s.sector))].sort();
  const mkt = normals(rand, N);
  const ym = normals(rand, N * Y);
  const sect: Record<string, Float32Array> = {};
  const ys: Record<string, Float32Array> = {};
  for (const s of sectors) {
    sect[s] = normals(rand, N);
    ys[s] = normals(rand, N * Y);
  }
  // Biotech partly moves with health care.
  if (sect.biotech && sect.health) {
    const k = Math.sqrt(0.84);
    for (let i = 0; i < N; i++) sect.biotech[i] = 0.4 * sect.health[i] + k * sect.biotech[i];
    for (let i = 0; i < N * Y; i++) ys.biotech[i] = 0.4 * ys.health[i] + k * ys.biotech[i];
  }

  const decay = 0.85;
  const yearlyVol = new Float64Array(Y);
  const end: Float32Array[] = [];
  const yearly = weights ? Array.from({ length: Y + 1 }, () => new Float32Array(N)) : undefined;
  if (yearly) yearly[0].fill(1);

  UNIVERSE.forEach((stock, j) => {
    const [a, b, c] = loadings(stock, mode);
    const regimes = regimesFor(stock, mode);
    const cum: number[] = [];
    let acc = 0;
    for (const [, p] of regimes) cum.push((acc += p));
    const mus = regimes.map(([g]) => Math.log(1 + g));
    for (let t = 0; t < Y; t++) yearlyVol[t] = stock.vol * Math.pow(decay, t);
    const sc = sect[stock.sector];
    const sy = ys[stock.sector];
    const w = weights ? weights[j] : 0;
    const out = new Float32Array(N);
    const own = normals(rand, N);
    const noise = normals(rand, N * Y);
    for (let n = 0; n < N; n++) {
      const u = ncdf(a * mkt[n] + b * sc[n] + c * own[n]);
      let r = 0;
      while (r < cum.length - 1 && u > cum[r]) r++;
      const mu = mus[r];
      let lv = 0;
      const base = n * Y;
      for (let t = 0; t < Y; t++) {
        const e = a * ym[base + t] + b * sy[base + t] + c * noise[base + t];
        lv += mu + e * yearlyVol[t];
        if (yearly && w > 0) yearly[t + 1][n] += w * Math.exp(lv);
      }
      out[n] = Math.exp(lv);
    }
    end.push(out);
  });
  return { end, yearly };
}

// ---------- statistics ----------

export function quantiles(v: Float32Array, invested = 1): SimStats {
  const s = Float32Array.from(v).sort();
  const N = s.length;
  let loss = 0;
  let tenX = 0;
  for (let i = 0; i < N; i++) {
    if (v[i] < invested) loss++;
    if (v[i] >= 10 * invested) tenX++;
  }
  return { p10: s[Math.floor(N * 0.1)], p50: s[Math.floor(N * 0.5)], p90: s[Math.floor(N * 0.9)], loss: loss / N, tenX: tenX / N, paths: N, invested };
}

export function toVector(w: Weights): Float64Array {
  const v = new Float64Array(UNIVERSE.length);
  for (const [k, x] of Object.entries(w)) {
    const i = TICKERS.indexOf(k);
    if (i >= 0) v[i] = x / 100;
  }
  return v;
}

/** Seeds the optimizer never sees: every reported number comes from these. */
export const TEST_SEEDS = [31, 47, 59];
export const TEST_PATHS = 15000;
export const SEARCH_SEED = 7;
export const SEARCH_PATHS = 12000;

/**
 * Evaluate a mix on the out-of-sample futures, in dollars. `start` is invested at year 0 and
 * `annual` is added at the start of every year (weekly deposits x 52), buying the same mix.
 * Defaults (1, 0) give values per $1 invested.
 */
export function evaluate(weights: Weights, Y: number, mode: SimMode, start = 1, annual = 0): { stats: SimStats; fan: FanPoint[] } {
  const w = toVector(weights);
  const runs = TEST_SEEDS.map((seed) => simulate(seed, TEST_PATHS, Y, mode, w));
  const total = TEST_SEEDS.length * TEST_PATHS;
  // Per path: growth of $1 from year 0 (g[t]), and deposits' units bought so far (each deposit
  // made at the start of year k buys annual / g[k-1] units of the $1-path).
  const growth = Array.from({ length: Y + 1 }, () => new Float32Array(total));
  for (let t = 0; t <= Y; t++) runs.forEach((r, i) => growth[t].set(r.yearly![t], i * TEST_PATHS));
  const units = new Float64Array(total).fill(start);
  const fan: FanPoint[] = [];
  let final = new Float32Array(total);
  for (let t = 0; t <= Y; t++) {
    if (t > 0 && annual > 0) {
      const g = growth[t - 1];
      for (let n = 0; n < total; n++) units[n] += annual / g[n];
    }
    const invested = start + annual * t;
    const v = new Float32Array(total);
    const g = growth[t];
    for (let n = 0; n < total; n++) v[n] = units[n] * g[n];
    const q = quantiles(v, invested);
    fan.push({ year: t, p10: q.p10, p50: q.p50, p90: q.p90, invested });
    if (t === Y) final = v;
  }
  return { stats: quantiles(final, start + annual * Y), fan };
}

/**
 * Hill-climb in 5% steps: maximise the top 10% while the bottom 10% stays at or above `floor`
 * (per $1). Runs on its own batch of futures; the caller re-checks the winner on TEST_SEEDS.
 */
export function optimize(opts: {
  maxStocks: number;
  floor: number;
  years: number;
  mode: SimMode;
  allowed?: string[];
  starts?: Weights[];
  onProgress?: (done: number, total: number) => void;
}): Weights | null {
  const { maxStocks, floor, years, mode } = opts;
  const K = UNIVERSE.length;
  const allowed = new Set(opts.allowed ?? TICKERS);
  const ok = TICKERS.map((t) => allowed.has(t));
  const { end } = simulate(SEARCH_SEED, SEARCH_PATHS, years, mode);
  const N = SEARCH_PATHS;
  const UNIT = 0.05;

  const buf = new Float32Array(N);
  const score = (v: Float32Array) => {
    buf.set(v);
    buf.sort();
    const p10 = buf[Math.floor(N * 0.1)];
    const p90 = buf[Math.floor(N * 0.9)];
    return { s: p10 >= floor ? p90 : -(floor - p10), p10 };
  };
  const portfolio = (units: Int8Array) => {
    const v = new Float32Array(N);
    for (let j = 0; j < K; j++) {
      if (!units[j]) continue;
      const e = end[j];
      const x = units[j] * UNIT;
      for (let n = 0; n < N; n++) v[n] += x * e[n];
    }
    return v;
  };

  // Starting points: given mixes (rounded to 5%), then random equal-weight picks.
  const rand = mulberry32(5);
  const starts: Int8Array[] = [];
  for (const w of opts.starts ?? []) {
    const u = new Int8Array(K);
    let sum = 0;
    TICKERS.forEach((t, j) => {
      if (ok[j] && w[t]) {
        u[j] = Math.round(w[t] / 5);
        sum += u[j];
      }
    });
    const held = [...u].filter((x) => x > 0).length;
    if (sum === 20 && held <= maxStocks) starts.push(u);
  }
  const pool = TICKERS.map((_, j) => j).filter((j) => ok[j]);
  const pick = Math.min(maxStocks, pool.length);
  while (starts.length < 7) {
    const idx = [...pool].sort(() => rand() - 0.5).slice(0, pick);
    const u = new Int8Array(K);
    let left = 20;
    idx.forEach((j, i) => {
      const x = Math.floor(20 / pick) + (i < 20 % pick ? 1 : 0);
      u[j] = x;
      left -= x;
    });
    if (left !== 0) u[idx[0]] += left;
    starts.push(u);
  }

  let best: { u: Int8Array; s: number } | null = null;
  starts.forEach((u0, si) => {
    const u = Int8Array.from(u0);
    let v = portfolio(u);
    let cur = score(v);
    let improved = true;
    const tmp = new Float32Array(N);
    while (improved) {
      improved = false;
      for (let i = 0; i < K; i++) {
        if (u[i] <= 0) continue;
        for (let j = 0; j < K; j++) {
          if (i === j || !ok[j] || u[i] <= 0) continue;
          const held = u.reduce((c, x) => c + (x > 0 ? 1 : 0), 0) - (u[i] === 1 ? 1 : 0) + (u[j] === 0 ? 1 : 0);
          if (held > maxStocks) continue;
          const ei = end[i];
          const ej = end[j];
          for (let n = 0; n < N; n++) tmp[n] = v[n] + UNIT * (ej[n] - ei[n]);
          const s = score(tmp);
          if (s.s > cur.s + 1e-5) {
            u[i]--;
            u[j]++;
            v = Float32Array.from(tmp);
            cur = s;
            improved = true;
          }
        }
      }
    }
    if (cur.p10 >= floor && (!best || cur.s > best.s)) best = { u: Int8Array.from(u), s: cur.s };
    opts.onProgress?.(si + 1, starts.length);
  });

  if (!best) return null;
  const out: Weights = {};
  const won = (best as { u: Int8Array }).u;
  TICKERS.forEach((t, j) => {
    if (won[j] > 0) out[t] = won[j] * 5;
  });
  return out;
}
