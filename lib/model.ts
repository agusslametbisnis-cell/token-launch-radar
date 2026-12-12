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
// likely is a token at all? It blends the category's token propensity (share
// of peers that already launched), age without a token, TVL tier, momentum
// and breadth. Value says "how big", readiness says "how soon-ish"; the
// dashboard lets a farmer sort by either, or by their product (expected value).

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
 * Peer multiples from the snapshot's live-token protocols: median mcap/TVL per
 * category, winsorised to [0.01, 1.25] so one outlier (a lone peer at 3x TVL,
 * or a miscategorised oracle) cannot price a whole board, then shrunk toward
 * the global median in log space with weight n/(n+8): a category with a single
 * peer mostly inherits the global multiple, a deep category keeps its own.
 */
function categoryStats(snapshot: Snapshot): { byCategory: Map<string, CategoryStats>; globalMultiple: number; livePeers: number } {
  const ratios = new Map<string, number[]>();
  const totals = new Map<string, number>();
  const launched = new Map<string, number>();
  const all: number[] = [];
  for (const p of snapshot.protocols) {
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
  const globalMultiple = all.length > 0 ? median(all) : 0.2;
  const byCategory = new Map<string, CategoryStats>();
  for (const [cat, total] of totals) {
    const rs = ratios.get(cat) ?? [];
    const n = rs.length;
    const shrunk = n === 0
      ? globalMultiple
      : Math.exp((n / (n + 8)) * Math.log(median(rs)) + (8 / (n + 8)) * Math.log(globalMultiple));
    byCategory.set(cat, {
      multiple: clamp(shrunk, 0.02, 1.6),
      peers: n,
      propensity: total > 0 ? (launched.get(cat) ?? 0) / total : 0,
    });
  }
  return { byCategory, globalMultiple, livePeers: all.length };
}

function ageDays(p: Protocol, asOf: string): number | null {
  if (p.listed_at === null) return null;
  const ms = Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${p.listed_at}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.max(0, Math.round(ms / 86_400_000)) : null;
}

/** Capital a farmer should be ready to park, scaled to protocol size. */
function capitalFor(tvl: number): number {
  if (tvl >= 500_000_000) return 5_000;
  if (tvl >= 150_000_000) return 2_500;
  if (tvl >= 50_000_000) return 1_000;
  if (tvl >= 15_000_000) return 500;
  return 250;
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

function verdictFor(readiness: number, valuePer1k: number): string {
  // valuePer1k runs ~$40-$180 on this snapshot (median ~$102): thresholds sit
  // on that scale, so "Farm now" means likely AND well paid per dollar farmed.
  if (readiness >= 58 && valuePer1k >= 110) return 'Farm now';
  if (readiness >= 50) return 'Farm steady';
  if (valuePer1k >= 150) return 'Cheap option';
  if (readiness >= 35) return 'Watch closely';
  return 'Long shot';
}

export interface Radar {
  as_of: string;
  source: string;
  floor_usd: number;
  universe: number;
  live_peers: number;
  global_multiple: number;
  watchlist_size: number;
  rows: BoardRow[];
  categories: { name: string; count: number; tvl_usd: number; implied_usd: number; multiple: number; peers: number }[];
}

export function buildRadar(snapshot: Snapshot): Radar {
  const watch = new Set(snapshot.watchlist);
  const { byCategory, globalMultiple, livePeers } = categoryStats(snapshot);
  const scored: Omit<BoardRow, 'rank' | 'farm_steps'>[] = [];

  for (const p of snapshot.protocols) {
    if (!isPreToken(p) && !watch.has(p.slug)) continue;
    const cat = p.category ?? 'Other';
    const stats = byCategory.get(cat) ?? { multiple: globalMultiple, peers: 0, propensity: 0 };
    const days = ageDays(p, snapshot.as_of);
    const momentum = 1 + clamp(p.change_7d ?? 0, -40, 40) / 100 * 0.35;
    const ageFactor = days === null ? 0.95 : clamp(0.82 + 0.16 * Math.log1p(days / 365) / Math.log(4), 0.82, 1.12);
    const breadth = 1 + Math.min(Math.max(p.chains.length - 1, 0), 9) * 0.008;
    const implied = Math.max(1, Math.round(p.tvl_usd * stats.multiple * momentum * ageFactor * breadth));

    const ageScore = days === null ? 0.4 : clamp(days / 900, 0, 1);
    const tvlScore = clamp((Math.log10(Math.max(p.tvl_usd, 1)) - 6.7) / 2.8, 0, 1);
    const growthScore = clamp(0.5 + (p.change_7d ?? 0) / 40, 0, 1);
    const breadthScore = clamp(p.chains.length / 8, 0, 1);
    const readiness = Math.round(100 * clamp(
      0.34 * stats.propensity + 0.24 * ageScore + 0.22 * tvlScore + 0.12 * growthScore + 0.08 * breadthScore,
      0, 1,
    ));

    const pool = Math.round(implied * 0.05);
    // If farmers park ~10% of TVL chasing a 5%-of-FDV community pool, each $1k
    // farmed claims pool / (0.10 x TVL) x $1k of implied value at launch.
    const valuePer1k = Math.round(pool / Math.max(0.1 * p.tvl_usd, 1) * 1000);
    const weeks = readiness >= 60 ? 8 : readiness >= 45 ? 12 : 16;
    const capital = capitalFor(p.tvl_usd);

    scored.push({
      slug: p.slug, name: p.name, category: cat, chains: p.chains,
      tvl_usd: p.tvl_usd, change_7d: p.change_7d, listed_at: p.listed_at, age_days: days,
      watchlist: watch.has(p.slug), implied_value_usd: implied,
      multiple: Math.round(stats.multiple * 1000) / 1000, peer_count: stats.peers,
      momentum_factor: Math.round(momentum * 1000) / 1000,
      age_factor: Math.round(ageFactor * 1000) / 1000,
      breadth_factor: Math.round(breadth * 1000) / 1000,
      readiness, community_pool_usd: pool, value_per_1k_usd: valuePer1k,
      capital_usd: capital, farm_weeks: weeks, est_cost_usd: costFor(p.chains, weeks),
      verdict: verdictFor(readiness, valuePer1k),
    });
  }

  scored.sort((a, b) => b.implied_value_usd - a.implied_value_usd || b.tvl_usd - a.tvl_usd || a.slug.localeCompare(b.slug));
  const rows: BoardRow[] = scored.map((r, i) => {
    const withRank = { ...r, rank: i + 1 };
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
    watchlist_size: snapshot.watchlist.length, rows,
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
