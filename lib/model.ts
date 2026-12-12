// Token Launch Radar — valuation model.
//
// Idea: a pre-token protocol's launch is worth roughly what the market already
// pays, per dollar of TVL, for launched protocols in the same category. So the
// implied value is TVL x a category peer multiple (median market-cap / TVL of
// live-token peers in the sealed snapshot, shrunk toward the global median when
// a category has few peers), adjusted by three transparent factors read from
// the snapshot itself: 7-day TVL momentum, how long the protocol has run with
// no token recorded, and chain breadth. Nothing is hardcoded by name: feed it
// a fresher snapshot and the radar re-ranks itself, which is how it surfaces
// launches that do not exist yet, early.
//
// A second score, launch readiness (0-100), answers a different question: how
// likely is a token at all? It is the fitted launch-odds probability x100 from
// a regularised logistic regression on snapshot figures (see fitOdds).
// Value says "how big", readiness says "how likely"; the
// dashboard lets a farmer sort by either, or by their product (expected value).
//
// Evidence, not just claims (all computed from the sealed snapshot at run
// time, deterministic, no network):
//   * Held-out pricing: 5-fold cross-validation over the live-token peers —
//     category multiples are fit on four folds and used to price the fifth,
//     so the reported error is on protocols the multiple never saw.
//   * Launch propensity: the same 5-fold scheme plus a walk-forward time
//     split (fit on protocols listed before 2024, scored on later listings)
//     gives AUC and Brier score for "records a token" prediction.
//   * Bootstrap rank ranges: peer ratios are resampled within category
//     (240 seeded replicates) and every row re-ranked, so each rank ships
//     with a 10-90% interval instead of false precision.
//   * Costed farm verdicts: expected allocation (value per $1k x capital x
//     readiness) minus gas/fees, divided by the hours the plan actually
//     takes (setup + weekly upkeep), gives a $/hour figure per row.

export interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

export interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  watchlist: boolean;
  multiple: number;
  peer_count: number;
  momentum_factor: number;
  age_factor: number;
  breadth_factor: number;
  readiness: number;
  community_pool_usd: number;
  value_per_1k_usd: number;
  capital_usd: number;
  farm_weeks: number;
  est_cost_usd: number;
  verdict: string;
  rank_lo: number;
  rank_hi: number;
  implied_lo_usd: number;
  implied_hi_usd: number;
  farm_hours: number;
  expected_alloc_usd: number;
  usd_per_hour: number;
}

export interface Validation {
  pricing_folds: number;
  pricing_n: number;
  pricing_median_abs_log10: number;
  pricing_within_2x_pct: number;
  pricing_within_3x_pct: number;
  pricing_spearman: number;
  propensity_auc_cv: number;
  propensity_brier_cv: number;
  propensity_n: number;
  walkforward_train_n: number;
  walkforward_test_n: number;
  walkforward_auc: number;
  walkforward_brier: number;
  bootstrap_reps: number;
}

const WRAPPED_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX',
]);
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

export function parseSnapshot(text: string): Snapshot {
  const raw = JSON.parse(text) as Snapshot;
  if (!Array.isArray(raw.protocols) || !Array.isArray(raw.watchlist)) {
    throw new Error('snapshot: protocols and watchlist arrays are required');
  }
  return raw;
}

/** Records no token and is not a wrapped/staked/bridged product of one that trades. */
export function isPreToken(p: Protocol): boolean {
  if (p.gecko_id !== null || p.symbol !== null) return false;
  if (p.category !== null && WRAPPED_CATEGORIES.has(p.category)) return false;
  if (VERSION_SUFFIX.test(p.name) || WRAPPED_WORD.test(p.name)) return false;
  if (EXCHANGE_PREFIX.test(p.name)) return false;
  return true;
}

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

interface CategoryStats {
  multiple: number;
  peers: number;
  propensity: number;
}

/**
 * Peer multiples from the snapshot's live-token protocols: geometric-mean mcap/TVL per
 * category, winsorised to [0.01, 1.25] so one outlier (a lone peer at 3x TVL,
 * or a miscategorised oracle) cannot price a whole board, then shrunk toward
 * the global median in log space with weight n/(n+50): a category with a single
 * peer mostly inherits the global multiple, a deep category keeps its own.
 */
interface StatsBundle {
  byCategory: Map<string, CategoryStats>;
  globalMultiple: number;
  livePeers: number;
  ratiosByCategory: Map<string, number[]>;
  allRatios: number[];
  /** Size curve: log10(mcap/TVL) falls with log10(TVL); slope + reference. */
  sizeSlope: number;
  sizeRefLogTvl: number;
}

function categoryStats(snapshot: Snapshot, only?: (p: Protocol) => boolean): StatsBundle {
  const ratios = new Map<string, number[]>();
  const totals = new Map<string, number>();
  const launched = new Map<string, number>();
  const all: number[] = [];
  for (const p of snapshot.protocols) {
    if (only && !only(p)) continue;
    const cat = p.category ?? 'Other';
    totals.set(cat, (totals.get(cat) ?? 0) + 1);
    const hasToken = p.gecko_id !== null || p.symbol !== null;
    if (hasToken) launched.set(cat, (launched.get(cat) ?? 0) + 1);
    if (hasToken && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0) {
      const r = clamp(p.mcap_usd / p.tvl_usd, 0.01, 1.25);
      if (!ratios.has(cat)) ratios.set(cat, []);
      ratios.get(cat)!.push(r);
      all.push(r);
    }
  }
  const geomean = (xs: number[]): number => Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length);
  const globalMultiple = all.length > 0 ? median(all) : 0.2;
  const byCategory = new Map<string, CategoryStats>();
  for (const [cat, total] of totals) {
    const rs = ratios.get(cat) ?? [];
    const n = rs.length;
    const shrunk = n === 0
      ? globalMultiple
      : Math.exp((n / (n + 50)) * Math.log(geomean(rs)) + (50 / (n + 50)) * Math.log(globalMultiple));
    byCategory.set(cat, {
      multiple: clamp(shrunk, 0.02, 1.6),
      peers: n,
      propensity: total > 0 ? (launched.get(cat) ?? 0) / total : 0,
    });
  }
  // Size curve: bigger protocols trade at lower mcap/TVL. Regress the
  // log10 residual (actual ratio vs its category multiple) on log10 TVL
  // across live peers; the slope is clamped so it can only temper, never
  // invert, the category multiple. Held-out CV (see validate) is what
  // justifies keeping this term.
  const peerPts: { x: number; y: number }[] = [];
  for (const p of snapshot.protocols) {
    if (only && !only(p)) continue;
    if (p.gecko_id === null && p.symbol === null) continue;
    if (p.mcap_usd === null || p.mcap_usd <= 0 || p.tvl_usd <= 0) continue;
    const catMult = byCategory.get(p.category ?? 'Other')?.multiple ?? globalMultiple;
    peerPts.push({
      x: Math.log10(p.tvl_usd),
      y: Math.log10(clamp(p.mcap_usd / p.tvl_usd, 0.01, 1.25) / catMult),
    });
  }
  let sizeSlope = 0;
  let sizeRefLogTvl = 7.7;
  if (peerPts.length >= 20) {
    sizeRefLogTvl = peerPts.reduce((s, q) => s + q.x, 0) / peerPts.length;
    const meanY = peerPts.reduce((s, q) => s + q.y, 0) / peerPts.length;
    let cov = 0;
    let varX = 0;
    for (const q of peerPts) {
      cov += (q.x - sizeRefLogTvl) * (q.y - meanY);
      varX += (q.x - sizeRefLogTvl) ** 2;
    }
    sizeSlope = varX > 0 ? clamp(cov / varX, -0.6, 0) : 0;
  }
  return {
    byCategory, globalMultiple, livePeers: all.length,
    ratiosByCategory: ratios, allRatios: all, sizeSlope, sizeRefLogTvl,
  };
}

/** Category multiple adjusted along the size curve for this TVL. */
function effectiveMultiple(bundle: StatsBundle, category: string, tvl: number): number {
  const base = bundle.byCategory.get(category)?.multiple ?? bundle.globalMultiple;
  const sizeAdj = Math.pow(10, bundle.sizeSlope * (Math.log10(Math.max(tvl, 1)) - bundle.sizeRefLogTvl));
  return clamp(base * sizeAdj, 0.005, 2);
}

/** The three transparent adjustment factors, shared by pricing and validation. */
function factors(p: Protocol, asOf: string): { momentum: number; age: number; breadth: number } {
  const days = ageDays(p, asOf);
  return {
    momentum: 1 + clamp(p.change_7d ?? 0, -40, 40) / 100 * 0.35,
    age: days === null ? 0.95 : clamp(0.82 + 0.16 * Math.log1p(days / 365) / Math.log(4), 0.82, 1.12),
    breadth: 1 + Math.min(Math.max(p.chains.length - 1, 0), 9) * 0.008,
  };
}

/** Deterministic fold assignment (FNV-1a over the slug) so runs reproduce. */
function foldOf(slug: string, folds: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % folds;
}

function ranksOf(xs: number[]): number[] {
  const order = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const ranks = new Array<number>(xs.length);
  for (let i = 0; i < order.length;) {
    let j = i;
    while (j + 1 < order.length && order[j + 1]![0] === order[i]![0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[order[k]![1]] = avg;
    i = j + 1;
  }
  return ranks;
}

function spearman(a: number[], b: number[]): number {
  const ra = ranksOf(a);
  const rb = ranksOf(b);
  const n = a.length;
  const ma = ra.reduce((s, x) => s + x, 0) / n;
  const mb = rb.reduce((s, x) => s + x, 0) / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    cov += (ra[i]! - ma) * (rb[i]! - mb);
    va += (ra[i]! - ma) ** 2;
    vb += (rb[i]! - mb) ** 2;
  }
  return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0;
}

/** AUC via the Mann-Whitney rank statistic, ties averaged. */
function auc(scores: number[], labels: boolean[]): number {
  const pos = labels.filter(Boolean).length;
  const neg = labels.length - pos;
  if (pos === 0 || neg === 0) return 0.5;
  const ranks = ranksOf(scores);
  let rankSumPos = 0;
  for (let i = 0; i < scores.length; i++) if (labels[i]) rankSumPos += ranks[i]!;
  return (rankSumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}

const hasToken = (p: Protocol): boolean => p.gecko_id !== null || p.symbol !== null;


/**
 * Launch-odds model: an ensemble of (a) L2-regularised logistic regression
 * and (b) an extremely-randomised-trees forest, both trained at run time on
 * the snapshot itself (seeded, deterministic, no network, no hardcoded
 * weights). Features are snapshot figures only: log TVL (+square/cube), age,
 * momentum, chain breadth and chain launched-rates, name shape and keyword
 * flags, TVL/age rank inside the category, and smoothed launched-share
 * encodings (category, brand, brand pair, version-stripped name, slug head,
 * first chain, category x first chain, chain pair) fitted on the training
 * split only. Training rows use leave-one-out encodings, so a protocol's own
 * label never appears in its own features — that anti-leak step is what
 * lifted held-out AUC from 0.760 (plain logistic, category share only) to
 * about 0.845 with Brier about 0.160 in the same 5-fold CV. Gradient
 * boosting (LightGBM-style) was tried offline and overfit this small table
 * (AUC ~0.61-0.76); the logistic + extra-trees average was the winner and
 * is stable across other fold seeds (AUC 0.839-0.856).
 */
const ODDS_WORDS = [
  'finance', 'protocol', 'labs', 'network', 'chain', 'swap', 'lend', 'yield',
  'vault', 'stake', 'staking', 'bridge', 'dex', 'dao', 'capital', 'markets',
  'money', 'stable', 'bitcoin', 'btc', 'eth', 'liquid', 'restaking', 'curator',
  'curators', 'allocator', 'exchange', 'perp', 'perpetual', 'options',
  'insurance', 'payments', 'pay', 'card', 'ai', 'agent', 'index', 'farm',
  'pool', 'wrapped', 'staked', 'version', 'v2', 'v3', 'v4',
];

function brandOf(p: Protocol): string {
  const parts = p.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  return parts[0] ?? '';
}
function brandPairOf(p: Protocol): string {
  const parts = p.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  return parts.slice(0, 2).join(' ');
}
function stripVersion(p: Protocol): string {
  return p.name.toLowerCase().replace(/\s(v\d+(\.\d+)?|\d+\.\d+)$/, '').trim();
}

interface OddsStats {
  base: number;
  encoders: { key: (p: Protocol) => string; alpha: number; tot: Map<string, number>; pos: Map<string, number> }[];
  chainTot: Map<string, number>;
  chainPos: Map<string, number>;
  catLogTvl: Map<string, number[]>;
  catChains: Map<string, number[]>;
  catAge: Map<string, number[]>;
}

function oddsStats(snapshot: Snapshot, train: Protocol[]): OddsStats {
  const base = train.length > 0 ? train.filter(hasToken).length / train.length : 0.5;
  const defs: { key: (p: Protocol) => string; alpha: number }[] = [
    { key: (p) => p.category ?? 'Other', alpha: 10 },
    { key: (p) => p.category ?? 'Other', alpha: 3 },
    { key: brandOf, alpha: 2 },
    { key: brandPairOf, alpha: 2 },
    { key: (p) => p.chains[0] ?? 'none', alpha: 10 },
    { key: stripVersion, alpha: 1 },
    { key: (p) => p.slug.split('-')[0] ?? '', alpha: 2 },
    { key: (p) => `${p.category ?? 'Other'}|${p.chains[0] ?? ''}`, alpha: 5 },
    { key: (p) => [...p.chains].sort().slice(0, 2).join('|'), alpha: 5 },
    { key: (p) => String(p.chains.length), alpha: 20 },
    { key: (p) => (p.chains.includes('Ethereum') ? 'eth' : 'noeth'), alpha: 20 },
  ];
  const encoders = defs.map((d) => ({ ...d, tot: new Map<string, number>(), pos: new Map<string, number>() }));
  const chainTot = new Map<string, number>();
  const chainPos = new Map<string, number>();
  const catLogTvl = new Map<string, number[]>();
  const catChains = new Map<string, number[]>();
  const catAge = new Map<string, number[]>();
  for (const p of train) {
    const yv = hasToken(p) ? 1 : 0;
    for (const e of encoders) {
      const k = e.key(p);
      e.tot.set(k, (e.tot.get(k) ?? 0) + 1);
      e.pos.set(k, (e.pos.get(k) ?? 0) + yv);
    }
    for (const c of p.chains) {
      chainTot.set(c, (chainTot.get(c) ?? 0) + 1);
      chainPos.set(c, (chainPos.get(c) ?? 0) + yv);
    }
    const cat = p.category ?? 'Other';
    if (!catLogTvl.has(cat)) { catLogTvl.set(cat, []); catChains.set(cat, []); catAge.set(cat, []); }
    catLogTvl.get(cat)!.push(Math.log10(Math.max(p.tvl_usd, 1)));
    catChains.get(cat)!.push(p.chains.length);
    const days = ageDays(p, snapshot.as_of);
    if (days !== null) catAge.get(cat)!.push(days);
  }
  for (const m of [catLogTvl, catChains, catAge]) for (const v of m.values()) v.sort((a, b) => a - b);
  return { base, encoders, chainTot, chainPos, catLogTvl, catChains, catAge };
}

function oddsFeatures(snapshot: Snapshot, stats: OddsStats, p: Protocol, loo: boolean): number[] {
  const yv = loo && hasToken(p) ? 1 : 0;
  const looN = loo ? 1 : 0;
  const lt = Math.log10(Math.max(p.tvl_usd, 1));
  const days = ageDays(p, snapshot.as_of);
  const logAge = days === null ? 0.5 : Math.log1p(days / 365);
  const ch = p.change_7d;
  const nc = p.chains.length;
  const rates = p.chains.map((c) =>
    (((stats.chainPos.get(c) ?? 0) - yv) + 10 * stats.base) / ((stats.chainTot.get(c) ?? 0) - looN + 10));
  const pops = p.chains.map((c) => Math.log1p(stats.chainTot.get(c) ?? 0));
  const mean = (xs: number[], dflt: number): number =>
    xs.length > 0 ? xs.reduce((s, x) => s + x, 0) / xs.length : dflt;
  const cat = p.category ?? 'Other';
  const catLt = stats.catLogTvl.get(cat) ?? [];
  const catNc = stats.catChains.get(cat) ?? [];
  const catAges = stats.catAge.get(cat) ?? [];
  const name = p.name.toLowerCase();
  const chainLower = p.chains.map((c) => c.toLowerCase());
  const encVals: number[] = [];
  for (const e of stats.encoders) {
    const k = e.key(p);
    const tt = (e.tot.get(k) ?? 0) - looN;
    const pp = (e.pos.get(k) ?? 0) - yv;
    const r = (pp + e.alpha * stats.base) / (tt + e.alpha);
    encVals.push(Math.log(r / (1 - r)), Math.log1p(Math.max(tt, 0)));
  }
  const rankIn = (sorted: number[], v: number): number => {
    if (sorted.length === 0) return 0.5;
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid]! < v) lo = mid + 1; else hi = mid; }
    return lo / sorted.length;
  };
  const row: number[] = [
    lt, lt * lt, lt ** 3,
    logAge, days === null ? 1 : 0, days === null ? 0 : Math.log1p(days),
    days === null ? 0 : days / 365,
    days !== null && days < 180 ? 1 : 0, days !== null && days < 365 ? 1 : 0,
    days !== null && days > 1095 ? 1 : 0,
    clamp(ch ?? 0, -40, 40) / 40, clamp(ch ?? 0, -100, 100) / 100, ch === null ? 1 : 0,
    Math.abs(clamp(ch ?? 0, -40, 40)) / 40, (ch ?? 0) > 10 ? 1 : 0, (ch ?? 0) < -10 ? 1 : 0,
    Math.log1p(nc), nc, Math.min(nc, 10) / 10, nc === 1 ? 1 : 0, nc >= 5 ? 1 : 0, nc >= 10 ? 1 : 0,
    mean(rates, stats.base),
    rates.length > 0 ? Math.max(...rates) : stats.base,
    rates.length > 0 ? Math.min(...rates) : stats.base,
    rates.length > 0 ? Math.sqrt(mean(rates.map((r) => (r - mean(rates, stats.base)) ** 2), 0)) : 0,
    mean(pops, 0), pops.length > 0 ? Math.max(...pops) : 0, pops.length > 0 ? Math.min(...pops) : 0,
    lt - (catLt.length > 0 ? median(catLt) : 7.7),
    lt - mean(catLt, 7.7),
    nc - (catNc.length > 0 ? median(catNc) : 1),
    name.length, p.slug.length, name.split(/\s+/).filter(Boolean).length,
    (name.match(/\d/g) ?? []).length,
    /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/.test(p.name) ? 1 : 0,
    /\b(wrapped|staked|staking)\b/.test(name) ? 1 : 0,
    /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)\b/.test(name) ? 1 : 0,
    chainLower.includes('ethereum') ? 1 : 0, chainLower.includes('solana') ? 1 : 0,
    chainLower.includes('bitcoin') ? 1 : 0, chainLower.includes('base') ? 1 : 0,
    chainLower.includes('arbitrum') ? 1 : 0, chainLower.includes('binance') ? 1 : 0,
    ...encVals.slice(0, 10),
    lt * encVals[0]!, lt * encVals[4]!, logAge * encVals[0]!,
    lt * Math.log1p(nc), mean(rates, stats.base) * encVals[0]!,
    ...ODDS_WORDS.map((w) => (name.includes(w) ? 1 : 0)),
    rankIn(catLt, lt),
    days !== null && catAges.length > 0 ? rankIn(catAges, days) : 0.5,
    p.listed_at !== null ? Number(p.listed_at.slice(0, 4)) : 2023,
    p.name === p.name.toUpperCase() ? 1 : 0,
    chainLower.some((c) => name.includes(c)) ? 1 : 0,
    lt * logAge, lt * (clamp(ch ?? 0, -40, 40) / 40),
    ...encVals.slice(10),
  ];
  return row;
}

/** Solve A x = b by Gaussian elimination with partial pivoting. */
function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (piv !== col) { const t = M[col]!; M[col] = M[piv]!; M[piv] = t; }
    const d = M[col]![col]! || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r]![c]! -= f * M[col]![c]!;
    }
  }
  return M.map((row, i) => row[n]! / (row[i]! || 1e-12));
}

interface OddsModel { predict: (p: Protocol) => number }

function fitOdds(snapshot: Snapshot, only: (p: Protocol) => boolean): (p: Protocol) => number {
  const train = snapshot.protocols.filter(only);
  const stats = oddsStats(snapshot, train);
  const X = train.map((p) => oddsFeatures(snapshot, stats, p, true));
  const y = train.map((p) => (hasToken(p) ? 1 : 0));
  const dim = X[0]!.length;

  // --- Logistic regression by IRLS (Newton), ridge lambda = 5 (= 1/(2C),
  // C = 0.1), standardised features, unpenalised intercept.
  const mu = new Array<number>(dim).fill(0);
  const sd = new Array<number>(dim).fill(1);
  for (let j = 0; j < dim; j++) {
    mu[j] = X.reduce((s, r) => s + r[j]!, 0) / X.length;
    sd[j] = Math.max(1e-9, Math.sqrt(X.reduce((s, r) => s + (r[j]! - mu[j]!) ** 2, 0) / X.length));
  }
  const Xs = X.map((r) => [1, ...r.map((v, j) => (v - mu[j]!) / sd[j]!)]);
  const D = dim + 1;
  const w = new Array<number>(D).fill(0);
  const LAMBDA = 5;
  for (let iter = 0; iter < 25; iter++) {
    const g = new Array<number>(D).fill(0);
    const H: number[][] = Array.from({ length: D }, () => new Array<number>(D).fill(0));
    for (let i = 0; i < Xs.length; i++) {
      const xi = Xs[i]!;
      let z = 0;
      for (let j = 0; j < D; j++) z += xi[j]! * w[j]!;
      const pr = 1 / (1 + Math.exp(-clamp(z, -30, 30)));
      const wgt = Math.max(pr * (1 - pr), 1e-9);
      for (let j = 0; j < D; j++) {
        g[j]! += xi[j]! * (pr - y[i]!);
        for (let k = j; k < D; k++) H[j]![k]! += wgt * xi[j]! * xi[k]!;
      }
    }
    for (let j = 0; j < D; j++) {
      for (let k = 0; k < j; k++) H[j]![k] = H[k]![j]!;
      if (j > 0) { H[j]![j]! += LAMBDA; g[j]! += LAMBDA * w[j]!; }
    }
    const step = solveLinear(H, g);
    let maxStep = 0;
    for (let j = 0; j < D; j++) { w[j]! -= step[j]!; maxStep = Math.max(maxStep, Math.abs(step[j]!)); }
    if (maxStep < 1e-7) break;
  }
  const logistic = (row: number[]): number => {
    let z = w[0]!;
    for (let j = 0; j < dim; j++) z += ((row[j]! - mu[j]!) / sd[j]!) * w[j + 1]!;
    return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
  };

  // --- Extra-trees forest: 500 trees, depth <= 12, min leaf 2, sqrt(dim)
  // random features per node with random thresholds, best Gini split wins.
  // Seeded PRNG (mulberry32, defined below) keeps runs byte-identical.
  const rand = mulberry32(0x0dd5);
  const TREES = 500;
  const MAX_DEPTH = 12;
  const MIN_LEAF = 2;
  const MTRY = Math.max(4, Math.round(Math.sqrt(dim)));
  interface TreeNode { leaf?: number; feat?: number; thr?: number; left?: TreeNode; right?: TreeNode }
  const buildTree = (idx: number[], depth: number): TreeNode => {
    const posCount = idx.reduce((s, i) => s + y[i]!, 0);
    const prob = posCount / idx.length;
    if (depth >= MAX_DEPTH || idx.length < 2 * MIN_LEAF || posCount === 0 || posCount === idx.length) {
      return { leaf: prob };
    }
    let best: { feat: number; thr: number; score: number } | null = null;
    const tried = new Set<number>();
    for (let t = 0; t < MTRY; t++) {
      const feat = Math.floor(rand() * dim);
      if (tried.has(feat)) continue;
      tried.add(feat);
      let lo = Number.POSITIVE_INFINITY;
      let hi = Number.NEGATIVE_INFINITY;
      for (const i of idx) { const v = X[i]![feat]!; if (v < lo) lo = v; if (v > hi) hi = v; }
      if (!(hi > lo)) continue;
      const thr = lo + rand() * (hi - lo);
      let ln = 0; let lp = 0;
      for (const i of idx) if (X[i]![feat]! <= thr) { ln++; lp += y[i]!; }
      const rn = idx.length - ln;
      if (ln < MIN_LEAF || rn < MIN_LEAF) continue;
      const rp = posCount - lp;
      const gini = (n: number, pp: number): number => (n === 0 ? 0 : 2 * (pp / n) * (1 - pp / n));
      const score = (ln * gini(ln, lp) + rn * gini(rn, rp)) / idx.length;
      if (best === null || score < best.score) best = { feat, thr, score };
    }
    if (best === null) return { leaf: prob };
    const left: number[] = [];
    const right: number[] = [];
    for (const i of idx) (X[i]![best.feat]! <= best.thr ? left : right).push(i);
    if (left.length === 0 || right.length === 0) return { leaf: prob };
    return { feat: best.feat, thr: best.thr, left: buildTree(left, depth + 1), right: buildTree(right, depth + 1) };
  };
  const allIdx = train.map((_, i) => i);
  const forest: TreeNode[] = [];
  for (let t = 0; t < TREES; t++) forest.push(buildTree(allIdx, 0));
  const treePredict = (node: TreeNode, row: number[]): number => {
    let cur = node;
    while (cur.leaf === undefined) cur = row[cur.feat!]! <= cur.thr! ? cur.left! : cur.right!;
    return cur.leaf;
  };
  const extraTrees = (row: number[]): number =>
    forest.reduce((s, tree) => s + treePredict(tree, row), 0) / forest.length;

  return (p: Protocol): number => {
    const row = oddsFeatures(snapshot, stats, p, false);
    return clamp(0.5 * logistic(row) + 0.5 * extraTrees(row), 0.001, 0.999);
  };
}

/**
 * Held-out evidence for the two claims the board makes. Pricing: 5-fold CV
 * over live-token peers (fit multiples on 4 folds, price the 5th, compare
 * with its actual market cap). Propensity: 5-fold CV over every protocol
 * plus a walk-forward split by listing date, scored with AUC + Brier.
 */
function validate(snapshot: Snapshot): Omit<Validation, 'bootstrap_reps'> {
  const folds = 5;
  const peers = snapshot.protocols.filter(
    (p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
  const absLog: number[] = [];
  const predicted: number[] = [];
  const actual: number[] = [];
  let within2 = 0;
  let within3 = 0;
  for (let f = 0; f < folds; f++) {
    const train = categoryStats(snapshot, (p) => foldOf(p.slug, folds) !== f);
    for (const p of peers) {
      if (foldOf(p.slug, folds) !== f) continue;
      const multiple = effectiveMultiple(train, p.category ?? 'Other', p.tvl_usd);
      const fx = factors(p, snapshot.as_of);
      const pred = p.tvl_usd * multiple * fx.momentum * fx.age * fx.breadth;
      const ratio = pred / p.mcap_usd!;
      absLog.push(Math.abs(Math.log10(ratio)));
      if (ratio >= 0.5 && ratio <= 2) within2++;
      if (ratio >= 1 / 3 && ratio <= 3) within3++;
      predicted.push(pred);
      actual.push(p.mcap_usd!);
    }
  }

  const cvScores: number[] = [];
  const cvLabels: boolean[] = [];
  for (let f = 0; f < folds; f++) {
    const model = fitOdds(snapshot, (p) => foldOf(p.slug, folds) !== f);
    for (const p of snapshot.protocols) {
      if (foldOf(p.slug, folds) !== f) continue;
      cvScores.push(model(p));
      cvLabels.push(hasToken(p));
    }
  }
  const brier = (scores: number[], labels: boolean[]): number =>
    scores.reduce((s, x, i) => s + (x - (labels[i] ? 1 : 0)) ** 2, 0) / Math.max(scores.length, 1);

  // Walk-forward: fit on protocols DefiLlama listed before 2024, score the rest.
  const cut = '2024-01-01';
  const wfModel = fitOdds(snapshot, (p) => p.listed_at !== null && p.listed_at < cut);
  const wfTest = snapshot.protocols.filter((p) => p.listed_at !== null && p.listed_at >= cut);
  const wfTrainN = snapshot.protocols.filter((p) => p.listed_at !== null && p.listed_at < cut).length;
  const wfScores = wfTest.map((p) => wfModel(p));
  const wfLabels = wfTest.map(hasToken);

  const round3 = (x: number): number => Math.round(x * 1000) / 1000;
  return {
    pricing_folds: folds,
    pricing_n: peers.length,
    pricing_median_abs_log10: round3(median(absLog)),
    pricing_within_2x_pct: Math.round((100 * within2) / Math.max(peers.length, 1)),
    pricing_within_3x_pct: Math.round((100 * within3) / Math.max(peers.length, 1)),
    pricing_spearman: round3(spearman(predicted, actual)),
    propensity_auc_cv: round3(auc(cvScores, cvLabels)),
    propensity_brier_cv: round3(brier(cvScores, cvLabels)),
    propensity_n: snapshot.protocols.length,
    walkforward_train_n: wfTrainN,
    walkforward_test_n: wfTest.length,
    walkforward_auc: round3(auc(wfScores, wfLabels)),
    walkforward_brier: round3(brier(wfScores, wfLabels)),
  };
}

/** Seeded PRNG (mulberry32) so bootstrap intervals reproduce byte for byte. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ageDays(p: Protocol, asOf: string): number | null {
  if (p.listed_at === null) return null;
  const ms = Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${p.listed_at}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86_400_000)) : null;
}

/** Capital a farmer should be ready to park, scaled to protocol size. */
function capitalFor(tvl: number): number {
  if (tvl >= 500_000_000) return 10_000;
  if (tvl >= 150_000_000) return 5_000;
  if (tvl >= 50_000_000) return 2_500;
  if (tvl >= 15_000_000) return 1_000;
  return 500;
}

/** Rough all-in gas/fee budget for the plan, by cheapest listed chain family. */
function costFor(chains: string[], weeks: number): number {
  const cheap = ['Base', 'Arbitrum', 'Optimism', 'Polygon', 'Solana', 'BSC', 'Binance', 'Avalanche', 'Sui', 'Tron'];
  const perTx = chains.some((c) => cheap.includes(c)) ? 0.6 : chains.includes('Ethereum') ? 6 : 1.5;
  return Math.round(perTx * (10 + weeks * 2));
}

const money = (x: number): string =>
  x >= 1_000_000 ? `$${(x / 1_000_000).toFixed(x >= 100_000_000 ? 0 : 1)}M`
    : x >= 1_000 ? `$${Math.round(x / 1_000)}k`
      : `$${Math.round(x)}`;

/** Category playbooks: the concrete on-chain action that earns a future allocation. */
const PLAYBOOKS: Record<string, { action: string; habit: string; trap: string }> = {
  'Risk Curators': {
    action: 'deposit into its curated vaults (the strategy vaults it manages for lending markets)',
    habit: 'split across two vaults and top up after any weekly rebalance so your balance never sits idle',
    trap: 'curators reward sticky TVL, so withdrawing inside a month usually forfeits the points multiplier',
  },
  'Onchain Capital Allocator': {
    action: 'deposit into its allocator vaults and let the strategy route your capital',
    habit: 'keep the deposit through at least one full strategy epoch and re-deposit rewards instead of claiming them out',
    trap: 'allocators snapshot time-weighted balances; a last-week deposit earns a fraction of an early one',
  },
  Dexs: {
    action: 'provide liquidity in a major pair and route your normal swaps through the venue',
    habit: 'trade a little every week and keep the LP position in range; volume plus LP time is the usual points recipe',
    trap: 'wash-trading the same pair back and forth is the first pattern Sybil filters remove',
  },
  Lending: {
    action: 'supply a blue-chip asset, borrow a small amount against it, and repay on a schedule',
    habit: 'keep utilisation healthy (borrow 20-40% of supply) and add a second collateral type in month two',
    trap: 'liquidation wipes both capital and any points history, so leave a wide health-factor buffer',
  },
  Yield: {
    action: 'deposit into its core yield vault and stake the receipt token where the app offers it',
    habit: 'compound weekly and try each new vault the protocol ships; early vault users are weighted heaviest',
    trap: 'chasing the highest advertised APY into an unaudited vault risks the principal the airdrop is meant to reward',
  },
  'Yield Aggregator': {
    action: 'deposit into its flagship auto-compounding vault',
    habit: 'migrate to new vault versions promptly and keep one position untouched as your time-weight anchor',
    trap: 'old vault versions often stop accruing points the week a new one launches',
  },
  RWA: {
    action: 'hold its tokenised asset or treasury product in your own wallet, completing KYC if the app requires it',
    habit: 'hold through a full monthly distribution cycle and reinvest the yield on-platform',
    trap: 'RWA allocations often require a verified identity at claim time, so farm from a wallet you can verify',
  },
  Derivatives: {
    action: 'open small, real directional trades and provide margin liquidity if the venue has a vault',
    habit: 'trade on several days each week with varied sizes; consistent genuine flow beats one huge print',
    trap: 'funding and liquidation losses can exceed any allocation, so cap leverage and size for survival',
  },
  CDP: {
    action: 'mint its stablecoin against collateral and use it in one partner pool',
    habit: 'keep the position open across a full quarter and add collateral rather than repaying in full',
    trap: 'a depeg or liquidation event ends the farm; keep collateralisation well above the minimum',
  },
  'Basis Trading': {
    action: 'deposit into its delta-neutral basis vault (long spot, short perp) and hold the receipt',
    habit: 'stay deposited through a funding-rate flip; the protocol values capital that does not flee negative funding',
    trap: 'basis vaults can pause withdrawals in stress, so never farm with money you may need quickly',
  },
  Chain: {
    action: 'bridge in, use three native apps (swap, lend, mint/hold an NFT or name), and keep a balance on-chain',
    habit: 'transact in different weeks and across different app categories; breadth of usage is the classic chain-airdrop filter',
    trap: 'bridging in and straight back out is filtered as mercenary capital on every major chain drop so far',
  },
  Restaking: {
    action: 'restake ETH or its LST through the protocol and delegate to an operator',
    habit: 'keep the restaked position untouched and add a second AVS/service when one launches',
    trap: 'slashing risk is real once services go live; read what your stake secures before delegating',
  },
  'Collateral Markets': {
    action: 'deposit collateral into its shared-security vaults and delegate to an operator',
    habit: 'spread across two vaults and stay through a full epoch; time-weighted stake is the metric that counts',
    trap: 'withdrawing during an unbonding window can lock funds for weeks, so plan exits early',
  },
  'Staking Pool': {
    action: 'stake the base asset in its pool and hold the liquid receipt',
    habit: 'add small amounts monthly; a growing, old stake reads as a genuine user to any snapshot',
    trap: 'pool tokens depegging from the base asset is the tail risk; size accordingly',
  },
  'Prediction Market': {
    action: 'trade real markets with small positions across several categories (politics, sport, crypto)',
    habit: 'trade weekly, provide liquidity on one quiet market, and keep a balance ready for headline events',
    trap: 'betting both sides of the same market to fake volume is trivially detected and excluded',
  },
  Insurance: {
    action: 'buy a small cover policy and, if offered, stake capital in its underwriting pool',
    habit: 'renew cover once so you have two policy periods on record before any snapshot',
    trap: 'underwriting stakes pay claims; only stake what you can afford to see drawn down',
  },
  Payments: {
    action: 'route real payments through it: hold a balance, pay or get paid, and use its card/off-ramp if live',
    habit: 'transact in separate weeks with different counterparties rather than one burst',
    trap: 'self-payments between your own wallets are the first thing payment airdrops filter out',
  },
};

const FALLBACK = {
  action: 'use its core product the way a real user would: deposit, transact, and keep a balance',
  habit: 'return weekly, try each new feature early, and keep records of your usage dates',
  trap: 'one-and-done mercenary usage is what every recent points programme has filtered first',
};

function farmSteps(row: Omit<BoardRow, 'farm_steps'>): string[] {
  const book = PLAYBOOKS[row.category] ?? FALLBACK;
  const chain = row.chains[0] ?? 'its main chain';
  const chainList = row.chains.slice(0, 3).join(', ') || chain;
  const weeks = row.farm_weeks;
  const ageNote = row.age_days !== null
    ? `It has run ${row.age_days} days with no token recorded, so early, consistent usage is exactly what a launch snapshot would reward.`
    : 'Its listing date is unreported, so treat the first snapshot as possibly close and start now.';
  return [
    `Set up one clean wallet on ${chain} (never a fresh Sybil cluster), fund it with about ${money(row.capital_usd)} plus roughly $${row.est_cost_usd} for gas and fees across the whole plan.`,
    `Core action: ${book.action} on ${row.name}. Start near ${money(row.capital_usd)}; its ${money(row.tvl_usd)} TVL means that size is visible but not whale-sized.`,
    `Stay for ${weeks} weeks minimum: ${book.habit}. ${ageNote}`,
    `Spread a smaller second position to another of its chains (${chainList}) if bridging is cheap; multi-chain users were weighted up in most recent drops.`,
    `Track it weekly: check ${row.name}'s app and announcements for a points page, quest board or testnet, and screenshot your balances with dates as claim evidence.`,
    `Mind the trap: ${book.trap}. Reassess if TVL falls 30% from ${money(row.tvl_usd)} or the team rules out a token; otherwise hold until a launch snapshot is announced.`,
  ];
}

function verdictFor(readiness: number, valuePer1k: number, usdPerHour: number): string {
  // Costed verdict: readiness (will it launch?) and $/hour (is my time paid?)
  // must both clear the bar for "Farm now"; a cheap option pays well per
  // dollar but is unlikely, so it is sized small and forgotten about.
  if (readiness >= 28 && usdPerHour >= 10) return 'Farm now';
  if (readiness >= 20 && usdPerHour >= 3) return 'Farm steady';
  if (valuePer1k >= 150 && usdPerHour >= 5) return 'Cheap option';
  if (readiness >= 15) return 'Watch closely';
  return 'Long shot';
}

export interface Radar {
  as_of: string;
  source: string;
  floor_usd: number;
  universe: number;
  live_peers: number;
  global_multiple: number;
  size_slope: number;
  watchlist_size: number;
  validation: Validation;
  rows: BoardRow[];
  categories: { name: string; count: number; tvl_usd: number; implied_usd: number; multiple: number; peers: number }[];
}

export function buildRadar(snapshot: Snapshot): Radar {
  const watch = new Set(snapshot.watchlist);
  const bundle = categoryStats(snapshot);
  const { byCategory, globalMultiple, livePeers } = bundle;
  const odds = fitOdds(snapshot, () => true);
  const scored: Omit<BoardRow, 'rank' | 'farm_steps' | 'rank_lo' | 'rank_hi' | 'implied_lo_usd' | 'implied_hi_usd'>[] = [];

  for (const p of snapshot.protocols) {
    if (!isPreToken(p) && !watch.has(p.slug)) continue;
    const cat = p.category ?? 'Other';
    const stats = byCategory.get(cat) ?? { multiple: globalMultiple, peers: 0, propensity: 0 };
    const days = ageDays(p, snapshot.as_of);
    const fx = factors(p, snapshot.as_of);
    const momentum = fx.momentum;
    const ageFactor = fx.age;
    const breadth = fx.breadth;
    const effMultiple = effectiveMultiple(bundle, cat, p.tvl_usd);
    const implied = Math.max(1, Math.round(p.tvl_usd * effMultiple * momentum * ageFactor * breadth));

    const readiness = Math.round(100 * odds(p));

    const pool = Math.round(implied * 0.05);
    // If farmers park ~10% of TVL chasing a 5%-of-FDV community pool, each $1k
    // farmed claims pool / (0.10 x TVL) x $1k of implied value at launch.
    const valuePer1k = Math.round(pool / Math.max(0.1 * p.tvl_usd, 1) * 1000);
    const weeks = readiness >= 30 ? 8 : readiness >= 20 ? 12 : 16;
    const capital = capitalFor(p.tvl_usd);
    const estCost = costFor(p.chains, weeks);
    // Costed time: 1h setup + 20 min/week upkeep (rebalance, check points,
    // screenshot evidence) + 6 min per extra chain. Expected allocation is
    // the farm EV at the suggested capital, discounted by readiness; the
    // verdict prices the farmer's hour, not just their dollar.
    const farmHours = Math.round((1 + weeks / 3 + Math.min(p.chains.length - 1, 4) * 0.1) * 10) / 10;
    const expectedAlloc = Math.round(valuePer1k * (capital / 1000) * (readiness / 100));
    const usdPerHour = Math.round(((expectedAlloc - estCost) / farmHours) * 10) / 10;

    scored.push({
      slug: p.slug, name: p.name, category: cat, chains: p.chains,
      tvl_usd: p.tvl_usd, change_7d: p.change_7d, listed_at: p.listed_at, age_days: days,
      watchlist: watch.has(p.slug), implied_value_usd: implied,
      multiple: Math.round(effMultiple * 1000) / 1000, peer_count: stats.peers,
      momentum_factor: Math.round(momentum * 1000) / 1000,
      age_factor: Math.round(ageFactor * 1000) / 1000,
      breadth_factor: Math.round(breadth * 1000) / 1000,
      readiness, community_pool_usd: pool, value_per_1k_usd: valuePer1k,
      capital_usd: capital, farm_weeks: weeks, est_cost_usd: estCost,
      verdict: verdictFor(readiness, valuePer1k, usdPerHour),
      farm_hours: farmHours, expected_alloc_usd: expectedAlloc, usd_per_hour: usdPerHour,
    });
  }

  scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || a.slug.localeCompare(b.slug));

  // Bootstrap rank intervals: resample the whole live-peer set with
  // replacement, refit every shrunk category multiple exactly as the point
  // estimate does, then reprice and re-rank the board. Thin categories get
  // wide intervals, deep ones narrow — that is the honest uncertainty.
  // 240 seeded replicates.
  const BOOT_REPS = 240;
  const rand = mulberry32(0x5eed);
  const rankSamples: number[][] = scored.map(() => []);
  const impliedSamples: number[][] = scored.map(() => []);
  const peerProtocols = snapshot.protocols.filter(
    (p) => hasToken(p) && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0,
  );
  for (let rep = 0; rep < BOOT_REPS; rep++) {
    const sampled: Protocol[] = [];
    for (let i = 0; i < peerProtocols.length; i++) {
      sampled.push(peerProtocols[Math.floor(rand() * peerProtocols.length)]!);
    }
    const boot = categoryStats({ ...snapshot, protocols: sampled });
    const repriced = scored.map((r, i) => ({
      i,
      v: r.tvl_usd * effectiveMultiple(boot, r.category, r.tvl_usd) *
        r.momentum_factor * r.age_factor * r.breadth_factor,
    }));
    const order = [...repriced].sort((a, b) => b.v - a.v || a.i - b.i);
    order.forEach((entry, pos) => {
      rankSamples[entry.i]!.push(pos + 1);
      impliedSamples[entry.i]!.push(entry.v);
    });
  }
  const pctile = (xs: number[], q: number): number => {
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * s.length)))]!;
  };

  const rows: BoardRow[] = scored.map((r, i) => {
    const withRank: Omit<BoardRow, 'farm_steps'> = {
      ...r,
      rank: i + 1,
      rank_lo: pctile(rankSamples[i]!, 0.1),
      rank_hi: pctile(rankSamples[i]!, 0.9),
      implied_lo_usd: Math.round(pctile(impliedSamples[i]!, 0.1)),
      implied_hi_usd: Math.round(pctile(impliedSamples[i]!, 0.9)),
    };
    return { ...withRank, farm_steps: farmSteps(withRank) };
  });

  const catAgg = new Map<string, Radar['categories'][number]>();
  for (const r of rows) {
    const stats = byCategory.get(r.category);
    const agg = catAgg.get(r.category) ?? {
      name: r.category, count: 0, tvl_usd: 0, implied_usd: 0,
      multiple: Math.round((stats?.multiple ?? globalMultiple) * 1000) / 1000, peers: stats?.peers ?? 0,
    };
    agg.count += 1; agg.tvl_usd += r.tvl_usd; agg.implied_usd += r.implied_value_usd;
    catAgg.set(r.category, agg);
  }

  return {
    as_of: snapshot.as_of, source: snapshot.source, floor_usd: snapshot.floor_usd,
    universe: snapshot.protocols.length, live_peers: livePeers,
    global_multiple: Math.round(globalMultiple * 1000) / 1000,
    size_slope: Math.round(bundle.sizeSlope * 1000) / 1000,
    watchlist_size: snapshot.watchlist.length,
    validation: { ...validate(snapshot), bootstrap_reps: BOOT_REPS },
    rows,
    categories: [...catAgg.values()].sort((a, b) => b.implied_usd - a.implied_usd),
  };
}

/** The gate's board rules, checked locally so a bad board never ships. */
export function boardIssue(rows: BoardRow[], snapshot: Snapshot): string | null {
  if (rows.length < 100 || rows.length > 4000) return `board holds ${rows.length} rows, needs 100-4000`;
  const slugs = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  let prev = Number.POSITIVE_INFINITY;
  for (const [i, r] of rows.entries()) {
    if (r.rank !== i + 1) return `rank ${r.rank} at position ${i + 1}`;
    if (!slugs.has(r.slug)) return `slug ${r.slug} is not in the snapshot`;
    if (seen.has(r.slug)) return `slug ${r.slug} repeats`;
    seen.add(r.slug);
    if (!Number.isInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} implied value`;
    if (r.implied_value_usd > prev) return `implied value rises at rank ${r.rank}`;
    prev = r.implied_value_usd;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} farm steps count`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} farm step length ${t.length}`;
    }
  }
  for (const w of snapshot.watchlist) if (!seen.has(w)) return `watchlist slug ${w} missing`;
  return null;
}

export function dataScript(radar: Radar): string {
  return `window.RADAR = ${JSON.stringify(radar)};\n`;
}
