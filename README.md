# token-launch-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

**Tokens that don't exist yet, priced before they launch — with the receipts.** Token Launch Radar
accounts for all **758 protocols** in the sealed DefiLlama snapshot: **128 live-token peers** price
the multiples, **198 pre-token protocols are ranked** (40 watchlist + 158 found early below the
floor), and the rest are wrapped/staked/bridged products or already launched. Every row carries a
bootstrap rank interval, a costed **$/hour farm verdict**, and a concrete farm plan (what to do,
how much capital, how long, what it costs, how many hours).

## Evidence first

All figures below are computed by `main.ts` from the sealed snapshot at run time — none are typed
in by hand, and re-running reproduces them byte for byte.

- **Held-out pricing:** 5-fold cross-validation over the 128 live peers (multiples fit on four
  folds, the fifth priced blind) lands **45% within 3×** and 25% within 2× of actual market cap,
  median error ×3.4, Spearman rank correlation 0.42. Pricing unlaunched tokens is hard; the board
  shows its error instead of hiding it.
- **Launch odds:** an ensemble of regularised logistic regression and an extra-trees forest
  (500 trees, depth ≤ 12, both trained at run time on the snapshot, seeded) over log TVL, age,
  momentum, chain breadth and chain launched-rates, name shape/keywords, category-relative TVL/age
  rank, and smoothed launched-share encodings (category, brand, version-stripped name, first chain,
  category × first chain). Training rows use **leave-one-out encodings**, so a protocol's own label
  never appears in its own features. Predicting "records a token" across all 758 protocols scores
  **AUC 0.839, Brier 0.163** in the same 5-fold CV — up from AUC 0.760 / Brier 0.198 for the plain
  logistic model and 0.649 / 0.226 for category-rate only. Gradient boosting was tried and overfit
  this small table (AUC 0.61–0.76 offline); the ensemble was stable across other fold seeds
  (AUC 0.839–0.856). Walk-forward (fit on 172 protocols listed before 2024, scored on 473 listed
  later) is AUC 0.633 — out-of-time is harder, and the dashboard says so. Readiness on the board is
  this fitted probability ×100; pre-token rows score low in absolute terms because the label is
  "records a token today", so readiness ranks how launch-like a protocol looks versus launched peers.
- **Rank uncertainty:** the live-peer set is bootstrap-resampled 240 times and the whole board
  re-ranked each time; every row ships a 10–90% rank and implied-value interval. Thin peer
  categories get wide intervals on purpose.
- **Costed verdicts:** expected allocation (value per $1k × suggested capital × readiness) minus
  gas/fees, divided by plan hours (1h setup + 20 min/week upkeep). "Farm now" requires readiness
  ≥ 28 **and** ≥ $10/hour — 2 protocols clear both bars, 5 more are "Farm steady" on this snapshot.

## The model

```
implied value = TVL × size-adjusted category peer multiple × momentum × age × breadth
```

- **Peer multiple** — geometric-mean market-cap/TVL of live-token protocols in the same category in the
  snapshot (winsorised, log-space), shrunk hard toward the global median (×0.21, weight n/(n+50))
  when a category has few peers — category medians alone were noisier in held-out CV. What the market
  already pays per TVL dollar for launched peers is the best price for an unlaunched one.
- **Size curve** — bigger protocols trade at lower mcap/TVL: a log–log regression on the live peers
  (slope −0.29) adjusts the category multiple by TVL, so a $2.8B curator is not priced like a $60M
  one. This term is what the held-out CV above validates.
- **Momentum** — 7-day TVL change (±40% weekly moves value ±14%).
- **Age** — years running with no token recorded is pent-up launch value (×0.82 new → ×1.12 veteran).
- **Breadth** — chains served, up to +7.2%.

A separate **readiness score (0–100)** is the launch-odds ensemble probability ×100: value says
how big, readiness says how likely. Farm economics assume a 5%-of-FDV
community pool chased by deposits of ~10% of TVL, giving an implied **value per $1k farmed** and,
after costing time and gas, a **$/hour** figure for every row. Nothing is hardcoded by name —
re-running on a fresher snapshot re-ranks the board, which is how the radar surfaces future
launches early, including protocols below the watchlist floor.

## Run it

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
# then open out/dashboard/index.html in a browser (no network needed)
```

Node 22.18 or later, standard library only. The program writes `board.json` (ranked rows with
implied values and farm plans), `data.js`, copies `dashboard/` and `screenshots/`, and writes
`dossier.json` via the vendored `vendor/makefun-board.ts`.

## Layout

- `main.ts` — entrypoint: snapshot in, board + dashboard + dossier out
- `lib/model.ts` — eligibility filter, peer-multiple valuation, readiness, farm playbooks
- `dashboard/` — static page (search, category/chain/segment filters, 6 sorts, detail drawer
  with factor breakdown and step-by-step farm plan)
- `screenshots/` — board, protocol detail, filtered view
- `vendor/makefun-board.ts` — make.fun's dossier library, copied byte for byte from the kit

---

Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards
