# token-launch-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/agusslametbisnis-cell/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

**Tokens that don't exist yet, priced before they launch.** Token Launch Radar reads a sealed
DefiLlama snapshot of every tracked protocol, finds the ones that record no token and are not a
wrapped or staked product of one that trades, and ranks them by implied launch value — each with a
concrete farm plan (what to do, how much capital, how long, what it costs).

## The model

```
implied value = TVL × category peer multiple × momentum × age × breadth
```

- **Peer multiple** — median market-cap/TVL of live-token protocols in the same category in the
  snapshot, shrunk toward the global median when a category has few peers. What the market already
  pays per TVL dollar for launched peers is the best price for an unlaunched one.
- **Momentum** — 7-day TVL change (±40% weekly moves value ±14%).
- **Age** — years running with no token recorded is pent-up launch value (×0.82 new → ×1.12 veteran).
- **Breadth** — chains served, up to +7.2%.

A separate **readiness score (0–100)** blends category token propensity, age, TVL tier, momentum
and breadth: value says how big, readiness says how likely. Farm economics assume a 5%-of-FDV
community pool chased by deposits of ~10% of TVL, giving an implied **value per $1k farmed** for
every row. Nothing is hardcoded by name — re-running on a fresher snapshot re-ranks the board,
which is how the radar surfaces future launches early, including protocols below the watchlist
floor.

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
