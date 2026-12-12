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
  median error ×3.4, Spearman rank correlation 0.39. Pricing unlaunched tokens is hard; the board
  shows its error instead of hiding it.
- **Launch odds:** a regularised logistic regression (log TVL + square, log age, momentum, chain
  breadth, category launched-share fitted per fold) predicting "records a token" across all 758
  protocols scores **AUC 0.760, Brier 0.198** in 5-fold CV — up from AUC 0.649 / Brier 0.226 for
  the category-rate-only model it replaced. Walk-forward (fit on 172 protocols listed before 2024,
  scored on 473 listed later) is AUC 0.596, Brier 0.327 — out-of-time is harder, and the dashboard
  says so. Readiness on the board is this fitted probability ×100.
- **Rank uncertainty:** the live-peer set is bootstrap-resampled 240 times and the whole board
  re-ranked each time; every row ships a 10–90% rank and implied-value interval. Thin peer
  categories get wide intervals on purpose.
- **Costed verdicts:** expected allocation (value per $1k × suggested capital × readiness) minus
  gas/fees, divided by plan hours (1h setup + 20 min/week upkeep). "Farm now" requires readiness
  ≥ 55 **and** ≥ $15/hour — 6 protocols clear both bars on this snapshot.

## The model

```
implied value = TVL × size-adjusted category peer multiple × momentum × age × breadth
```

- **Peer multiple** — median market-cap/TVL of live-token protocols in the same category in the
  snapshot, shrunk toward the global median (×0.21) when a category has few peers. What the market
  already pays per TVL dollar for launched peers is the best price for an unlaunched one.
- **Size curve** — bigger protocols trade at lower mcap/TVL: a log–log regression on the live peers
  (slope −0.29) adjusts the category multiple by TVL, so a $2.8B curator is not priced like a $60M
  one. This term is what the held-out CV above validates.
- **Momentum** — 7-day TVL change (±40% weekly moves value ±14%).
- **Age** — years running with no token recorded is pent-up launch value (×0.82 new → ×1.12 veteran).
- **Breadth** — chains served, up to +7.2%.

A separate **readiness score (0–100)** blends category token propensity, age, TVL tier, momentum
and breadth: value says how big, readiness says how likely. Farm economics assume a 5%-of-FDV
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
