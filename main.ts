// Token Launch Radar — entrypoint (Node 22, standard library only).
//
// Reads the sealed DefiLlama snapshot (/input/snapshot.json, or --input),
// scores every pre-token protocol with lib/model.ts, and writes:
//   /output/board.json    ranked board (implied value + farm plan per row)
//   /output/data.js       the same radar, for the static dashboard
//   /output/dashboard/    copied from this repo (renders with no network)
//   /output/screenshots/  copied from this repo
//   /output/dossier.json  buildDossier from vendor/makefun-board.ts
//
// Local run: mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) {
  process.stderr.write(`token-launch-radar: no snapshot at ${inputFile} (pass --input <snapshot.json|dir>)\n`);
  process.exit(2);
}
const out = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const radar = buildRadar(snapshot);
const issue = boardIssue(radar.rows, snapshot);
if (issue !== null) {
  process.stderr.write(`token-launch-radar: board would fail the gate: ${issue}\n`);
  process.exit(1);
}

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'board.json'), `${JSON.stringify({
  as_of: radar.as_of,
  model: 'implied = TVL x size-adjusted category peer multiple (median mcap/TVL of live-token peers, shrunk to global, log-log size curve) x momentum x age x breadth; rank/implied intervals from 240 bootstrap replicates; farm verdict costed in $/hour',
  coverage: {
    universe: radar.universe,
    live_peers: radar.live_peers,
    ranked: radar.rows.length,
    watchlist: radar.watchlist_size,
  },
  validation: radar.validation,
  rows: radar.rows,
})}\n`);
writeFileSync(join(out, 'data.js'), dataScript(radar));

function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from).sort()) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

const dash = copyFiles(join(here, 'dashboard'), join(out, 'dashboard'));
const shots = copyFiles(join(here, 'screenshots'), join(out, 'screenshots'));
if (shots.length < 3) {
  process.stderr.write(`token-launch-radar: screenshots/ holds ${shots.length} images, needs 3 (board, detail, filtered)\n`);
  process.exit(1);
}

writeFileSync(join(out, 'dossier.json'), buildDossier(out, {
  text_max_bytes: 65_536,
  screenshots: { max: 4, max_bytes: 524_288 },
  dashboard: { max_files: 400, max_bytes: 4_194_304 },
}));

const top = radar.rows[0]!;
process.stdout.write(
  `token-launch-radar: ${radar.universe} protocols scanned, ${radar.rows.length} pre-token ranked ` +
  `(${radar.watchlist_size} watchlist covered), ${radar.live_peers} live peers priced the multiples\n` +
  `token-launch-radar: held-out pricing ${radar.validation.pricing_within_3x_pct}% within 3x ` +
  `(${radar.validation.pricing_folds}-fold CV, n=${radar.validation.pricing_n}), propensity AUC ` +
  `${radar.validation.propensity_auc_cv} / Brier ${radar.validation.propensity_brier_cv}, ` +
  `walk-forward AUC ${radar.validation.walkforward_auc}\n` +
  `token-launch-radar: #1 ${top.name} implied $${top.implied_value_usd.toLocaleString('en-US')} ` +
  `(TVL $${top.tvl_usd.toLocaleString('en-US')} x ${top.multiple} peer multiple)\n` +
  `token-launch-radar: wrote board.json, data.js, dashboard (${dash.length} files), ` +
  `screenshots (${shots.length}), dossier.json to ${out}\n`,
);
