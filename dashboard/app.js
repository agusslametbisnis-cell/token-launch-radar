// Token Launch Radar dashboard.
//
// Everything on this page is computed by main.ts from the sealed DefiLlama
// snapshot and handed over as window.RADAR (data.js). No network, no framework.
//
// The model, in one line per idea:
//   implied value = TVL x category peer multiple x momentum x age x breadth
//   peer multiple = median market-cap/TVL of live-token protocols in the same
//                   category, winsorised and shrunk to the global median in
//                   log space (n/(n+8) weight), so one outlier peer cannot
//                   price a whole category
//   readiness     = launch odds x100 from a logistic + extra-trees ensemble
//                   years run with no token, TVL tier, momentum, chain breadth
//   farm economics assume a 5%-of-FDV community pool chased by ~10% of TVL,
//                   giving an implied value per $1k farmed for every row.
// Evidence shipped with the board: 5-fold held-out pricing error on the
// live peers, AUC/Brier for launch propensity (CV + walk-forward by listing
// date), bootstrap rank intervals per row, and a costed $/hour farm verdict.
// Because the ranking reads the snapshot's own figures (never a hand-kept list
// of names), re-running main.ts on a fresher snapshot re-ranks the board and
// surfaces pre-token protocols the watchlist floor has not caught yet.

(function () {
  'use strict';
  var R = window.RADAR;
  var app = document.getElementById('app');
  if (!R || !R.rows) {
    app.innerHTML = '<div class="wrap"><h1>Token Launch Radar</h1><p>No data.js beside this page yet: run main.ts first.</p></div>';
    return;
  }
  var rows = R.rows;

  // ---------- formatting ----------
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(x) {
    if (x >= 1e9) return '$' + (x / 1e9).toFixed(2) + 'B';
    if (x >= 1e6) return '$' + (x / 1e6).toFixed(x >= 1e8 ? 0 : 1) + 'M';
    if (x >= 1e3) return '$' + Math.round(x / 1e3) + 'k';
    return '$' + Math.round(x);
  }
  function pct(x) {
    if (x === null || x === undefined) return '<span class="flat">—</span>';
    var cls = x > 0.05 ? 'up' : x < -0.05 ? 'down' : 'flat';
    return '<span class="' + cls + '">' + (x > 0 ? '+' : '') + x.toFixed(1) + '%</span>';
  }
  function ageText(r) {
    if (r.age_days === null) return 'unreported';
    if (r.age_days >= 365) return (r.age_days / 365).toFixed(1) + ' yrs, no token';
    return r.age_days + ' days, no token';
  }
  function verdictClass(v) { return 'v-' + v.toLowerCase().replace(/\s+/g, '-'); }
  function peerWord(n) { return n + (n === 1 ? ' peer' : ' peers'); }

  // ---------- state (seedable from the URL, so views are shareable) ----------
  var q = new URLSearchParams(location.search);
  var state = {
    search: q.get('q') || '',
    category: q.get('cat') || 'All',
    chain: q.get('chain') || 'All',
    segment: q.get('seg') || 'all', // all | watchlist | early
    sort: q.get('sort') || 'implied',
    minReady: Number(q.get('ready') || 0),
    selected: q.get('detail') || null,
  };

  var categories = ['All'].concat(R.categories.map(function (c) { return c.name; }));
  var chainSet = {};
  rows.forEach(function (r) { r.chains.forEach(function (c) { chainSet[c] = (chainSet[c] || 0) + 1; }); });
  var chains = ['All'].concat(Object.keys(chainSet).sort(function (a, b) { return chainSet[b] - chainSet[a]; }).slice(0, 24));

  var totalImplied = rows.reduce(function (n, r) { return n + r.implied_value_usd; }, 0);
  var totalTvl = rows.reduce(function (n, r) { return n + r.tvl_usd; }, 0);
  var farmNow = rows.filter(function (r) { return r.verdict === 'Farm now'; }).length;

  // ---------- static frame ----------
  function stat(k, v, d, cls) {
    return '<div class="stat"><div class="k">' + k + '</div><div class="v ' + (cls || '') + '">' + v +
      '</div><div class="d">' + d + '</div></div>';
  }

  function podium() {
    return '<div class="podium">' + rows.slice(0, 3).map(function (r) {
      return '<button class="card" data-open="' + esc(r.slug) + '">' +
        '<div class="rank">#' + r.rank + ' ON THE RADAR' + (r.watchlist ? ' · WATCHLIST' : ' · EARLY') + '</div>' +
        '<h3>' + esc(r.name) + '</h3><div class="cat">' + esc(r.category) + ' · ' + esc(r.chains.slice(0, 3).join(', ')) + '</div>' +
        '<div class="val num">' + money(r.implied_value_usd) + '</div>' +
        '<div class="meta"><span>implied launch value</span><span>TVL ' + money(r.tvl_usd) + '</span>' +
        '<span>×' + r.multiple.toFixed(2) + ' peers</span><span>readiness ' + r.readiness + '/100</span></div></button>';
    }).join('') + '</div>';
  }

  function validationPanel() {
    var v = R.validation;
    if (!v) return '';
    function cell(k, val, d) {
      return '<div class="factor"><b>' + k + ' <span class="tag">' + val + '</span></b>' + d + '</div>';
    }
    return '<section class="panel"><h2>Evidence first — how this model did on protocols it never saw</h2>' +
      '<p class="sub">All figures computed by main.ts from the sealed snapshot at run time; nothing is typed in by hand.</p>' +
      '<div class="factors">' +
      cell('Held-out pricing', v.pricing_within_3x_pct + '% within 3×',
        v.pricing_folds + '-fold cross-validation over all ' + v.pricing_n + ' live-token peers: multiples fit on four folds, the fifth priced blind. ' +
        'Median error ×' + Math.pow(10, v.pricing_median_abs_log10).toFixed(1) + ', ' + v.pricing_within_2x_pct + '% within 2×, rank correlation (Spearman) ' + v.pricing_spearman.toFixed(2) + '.') +
      cell('Launch propensity', 'AUC ' + v.propensity_auc_cv.toFixed(2),
        'Predicting "records a token" across all ' + v.propensity_n + ' protocols, ' + v.pricing_folds + '-fold CV: AUC ' +
        v.propensity_auc_cv.toFixed(3) + ', Brier ' + v.propensity_brier_cv.toFixed(3) + ' (lower is better; 0.25 is a coin flip at this base rate).') +
      cell('Walk-forward', 'AUC ' + v.walkforward_auc.toFixed(2),
        'Fit on the ' + v.walkforward_train_n + ' protocols listed before 2024, scored on the ' + v.walkforward_test_n +
        ' listed later: AUC ' + v.walkforward_auc.toFixed(3) + ', Brier ' + v.walkforward_brier.toFixed(3) +
        '. Weaker out-of-time — category fashion moves, and the board says so.') +
      cell('Rank uncertainty', v.bootstrap_reps + ' bootstraps',
        'The live-peer set is resampled and the whole board re-ranked ' + v.bootstrap_reps +
        ' times; every row carries its 10–90% rank and implied-value interval. Thin peer categories get wide intervals on purpose.') +
      cell('Costed verdicts', '$/hour',
        'Expected allocation (value per $1k × suggested capital × readiness) minus gas/fees, divided by plan hours ' +
        '(1h setup + 20 min/week upkeep). "Farm now" needs readiness ≥ 28 and ≥ $10/hour.') +
      cell('Coverage', R.universe + ' scanned',
        'Every protocol in the snapshot is accounted for: ' + R.live_peers + ' live peers price the multiples, ' +
        rows.length + ' pre-token protocols are ranked (' + R.watchlist_size + ' watchlist + ' + (rows.length - R.watchlist_size) + ' early), the rest are wrapped/staked/bridged products or already launched.') +
      '</div></section>';
  }

  function methodology() {
    return '<section class="panel"><h2>How the radar prices a token that does not exist yet</h2>' +
      '<p class="sub">Priced from the snapshot\'s own figures — ' + R.live_peers + ' live-token peers set the multiples; no name is hardcoded.</p>' +
      '<div class="formula">implied = TVL × peer multiple × momentum × age × breadth</div>' +
      '<div class="factors">' +
      '<div class="factor"><b>Peer multiple <span class="tag">median mcap/TVL</span></b>What the market already pays per TVL dollar for launched protocols in the same category, shrunk toward the global ×' + R.global_multiple.toFixed(2) + ' when a category has few peers.</div>' +
      '<div class="factor"><b>Momentum <span class="tag">7-day TVL change</span></b>A protocol gaining TVL this week is gaining the users a launch would reward; ±40% weekly moves the value ±14%.</div>' +
      '<div class="factor"><b>Age without a token <span class="tag">listed_at → snapshot</span></b>Years of running tokenless is pent-up launch value: the factor rises from ×0.82 (new) to ×1.12 (veteran).</div>' +
      '<div class="factor"><b>Chain breadth <span class="tag">chains served</span></b>Each extra chain adds up to +0.8%: more surfaces where users can be counted at a snapshot.</div>' +
      '<div class="factor"><b>Readiness = launch odds ×100</b>Separate from value: an ensemble of regularised logistic regression and an extra-trees forest on log TVL, age, momentum, chain breadth/rates, name shape and leave-one-out launched-share encodings (category, brand, chains) — how likely a token is, not how big.</div>' +
      '<div class="factor"><b>Size curve <span class="tag">slope ' + R.size_slope.toFixed(2) + '</span></b>Bigger protocols trade at lower mcap/TVL: the category multiple is adjusted along a log–log size curve fit on the live peers, so a $2.8B curator is not priced like a $60M one.</div>' +
      '<div class="factor"><b>Value per $1k farmed → $/hour</b>Assumes a 5%-of-FDV community pool chased by deposits equal to 10% of TVL, then costs the plan in hours and gas. The verdict prices your time, not just your capital.</div>' +
      '</div>' +
      '<p class="note">Watchlist = the house floor (≥ ' + money(R.floor_usd) + ' TVL, no token recorded, not a wrapped/staked product). ' +
      'The radar ranks ' + (rows.length - R.watchlist_size) + ' earlier protocols below that floor too — that is where launches are found before they are obvious. ' +
      '“Records no token” is DefiLlama\'s record, not proof a token cannot exist. Implied value is this entry\'s claim, never a promise.</p></section>';
  }

  function categoryPanel() {
    var max = R.categories[0] ? R.categories[0].implied_usd : 1;
    var bars = R.categories.slice(0, 9).map(function (c) {
      return '<div class="catbar"><button data-cat="' + esc(c.name) + '" title="Filter the board to ' + esc(c.name) + '">' +
        esc(c.name) + ' (' + c.count + ')</button>' +
        '<div class="bar"><div class="fill" style="width:' + Math.max(2, 100 * c.implied_usd / max).toFixed(1) + '%"></div></div>' +
        '<div class="amt num">' + money(c.implied_usd) + ' · ×' + c.multiple.toFixed(2) + '</div></div>';
    }).join('');
    return '<section class="panel"><h2>Where the unlaunched value sits</h2>' +
      '<p class="sub">Implied launch value by category, with the peer multiple behind it. Click a category to filter the board.</p>' +
      bars + '</section>';
  }

  function scatter() {
    // log TVL (x) vs log implied (y); dot colour = readiness. Pure SVG, no library.
    var W = 520, H = 240, pad = 34;
    var xs = rows.map(function (r) { return Math.log10(r.tvl_usd); });
    var ys = rows.map(function (r) { return Math.log10(r.implied_value_usd); });
    var x0 = Math.min.apply(null, xs), x1 = Math.max.apply(null, xs);
    var y0 = Math.min.apply(null, ys), y1 = Math.max.apply(null, ys);
    var dots = rows.map(function (r) {
      var cx = pad + (Math.log10(r.tvl_usd) - x0) / (x1 - x0) * (W - pad - 10);
      var cy = H - pad - (Math.log10(r.implied_value_usd) - y0) / (y1 - y0) * (H - pad - 12);
      var fill = r.readiness >= 28 ? '#2ee6a8' : r.readiness >= 18 ? '#ffb454' : '#5ec8ff';
      return '<circle cx="' + cx.toFixed(1) + '" cy="' + cy.toFixed(1) + '" r="' + (r.rank <= 3 ? 5 : 3) +
        '" fill="' + fill + '" fill-opacity="0.75"><title>' + esc(r.name) + ' — TVL ' + money(r.tvl_usd) +
        ', implied ' + money(r.implied_value_usd) + ', readiness ' + r.readiness + '</title></circle>';
    }).join('');
    return '<section class="panel"><h2>Size vs implied value</h2>' +
      '<p class="sub">Each dot is a pre-token protocol (log–log). Green = readiness ≥ 28, amber ≥ 18. Dots above the diagonal crowd are priced rich by their peers.</p>' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Scatter of TVL against implied value">' +
      '<line x1="' + pad + '" y1="' + (H - pad) + '" x2="' + (W - 10) + '" y2="' + (H - pad) + '" stroke="#27405f"/>' +
      '<line x1="' + pad + '" y1="8" x2="' + pad + '" y2="' + (H - pad) + '" stroke="#27405f"/>' + dots +
      '<text x="' + (W - 10) + '" y="' + (H - 10) + '" fill="#647d95" font-size="11" text-anchor="end">TVL →</text>' +
      '<text x="6" y="16" fill="#647d95" font-size="11">implied ↑</text></svg></section>';
  }

  function controls() {
    function opts(list, cur) {
      return list.map(function (o) {
        return '<option' + (o === cur ? ' selected' : '') + ' value="' + esc(o) + '">' + esc(o) + '</option>';
      }).join('');
    }
    function segBtn(v, label) {
      return '<button data-seg="' + v + '" class="' + (state.segment === v ? 'on' : '') + '">' + label + '</button>';
    }
    return '<div class="controls"><div class="row">' +
      '<div><label for="f-search">Search</label><input id="f-search" type="search" placeholder="Protocol name…" value="' + esc(state.search) + '"></div>' +
      '<div><label for="f-cat">Category</label><select id="f-cat">' + opts(categories, state.category) + '</select></div>' +
      '<div><label for="f-chain">Chain</label><select id="f-chain">' + opts(chains, state.chain) + '</select></div>' +
      '<div><label>Segment</label><div class="seg">' + segBtn('all', 'All ' + rows.length) +
      segBtn('watchlist', 'Watchlist ' + R.watchlist_size) + segBtn('early', 'Early ' + (rows.length - R.watchlist_size)) + '</div></div>' +
      '<div><label for="f-sort">Sort by</label><select id="f-sort">' +
      [['implied', 'Implied value'], ['expected', 'Expected value (value × readiness)'], ['readiness', 'Readiness'],
       ['perhour', 'Farm $/hour (costed)'], ['per1k', 'Value per $1k farmed'], ['tvl', 'TVL'], ['growth', '7-day growth']]
        .map(function (o) { return '<option value="' + o[0] + '"' + (state.sort === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') +
      '</select></div>' +
      '<div><label for="f-ready">Min readiness <span id="ready-val">' + state.minReady + '</span></label>' +
      '<input id="f-ready" type="range" min="0" max="80" step="5" value="' + state.minReady + '"></div>' +
      '<div class="showing" id="showing"></div>' +
      '</div></div>';
  }

  // ---------- board ----------
  function visibleRows() {
    var needle = state.search.trim().toLowerCase();
    var list = rows.filter(function (r) {
      if (needle && r.name.toLowerCase().indexOf(needle) === -1 && r.slug.indexOf(needle) === -1) return false;
      if (state.category !== 'All' && r.category !== state.category) return false;
      if (state.chain !== 'All' && r.chains.indexOf(state.chain) === -1) return false;
      if (state.segment === 'watchlist' && !r.watchlist) return false;
      if (state.segment === 'early' && r.watchlist) return false;
      if (r.readiness < state.minReady) return false;
      return true;
    });
    var key = {
      implied: function (r) { return r.implied_value_usd; },
      expected: function (r) { return r.implied_value_usd * r.readiness; },
      readiness: function (r) { return r.readiness * 1e12 + r.implied_value_usd; },
      perhour: function (r) { return r.usd_per_hour * 1e12 + r.implied_value_usd; },
      per1k: function (r) { return r.value_per_1k_usd * 1e9 + r.implied_value_usd; },
      tvl: function (r) { return r.tvl_usd; },
      growth: function (r) { return (r.change_7d === null ? -999 : r.change_7d) * 1e12 + r.implied_value_usd; },
    }[state.sort];
    return list.sort(function (a, b) { return key(b) - key(a); });
  }

  function boardHtml(list) {
    if (list.length === 0) {
      return '<div class="empty">No protocol matches those filters. Loosen the readiness floor or clear the search — the radar only hides what you ask it to.</div>';
    }
    var body = list.map(function (r) {
      return '<tr data-open="' + esc(r.slug) + '" class="' + (r.rank <= 3 ? 'top ' : '') + (state.selected === r.slug ? 'sel' : '') + '">' +
        '<td class="rank num">' + r.rank + '</td>' +
        '<td><span class="pname">' + esc(r.name) + '</span>' +
        (r.watchlist ? '<span class="chip watch">Watchlist</span>' : '<span class="chip early">Early</span>') +
        '<div class="pmeta">' + esc(r.category) + ' · ' + esc(r.chains.slice(0, 4).join(', ')) +
        (r.chains.length > 4 ? ' +' + (r.chains.length - 4) : '') + ' · ' + ageText(r) + '</div></td>' +
        '<td class="r"><span class="valcell num">' + money(r.implied_value_usd) + '</span>' +
        '<div class="pmeta num">' + money(r.implied_lo_usd) + '–' + money(r.implied_hi_usd) + ' · rank ' + r.rank_lo + '–' + r.rank_hi + '</div></td>' +
        '<td class="r num hide-m">' + money(r.tvl_usd) + '<div class="pmeta">×' + r.multiple.toFixed(2) + ' · ' + peerWord(r.peer_count) + '</div></td>' +
        '<td class="r num hide-m">' + pct(r.change_7d) + '</td>' +
        '<td class="r"><div class="ready' + (r.readiness >= 28 ? ' hot' : '') + '"><span class="num">' + r.readiness +
        '</span><span class="track"><span class="fill" style="display:block;width:' + r.readiness + '%"></span></span></div></td>' +
        '<td class="r num hide-m">' + money(r.value_per_1k_usd) + '<div class="pmeta">per $1k farmed</div></td>' +
        '<td class="r"><span class="verdict ' + verdictClass(r.verdict) + '">' + esc(r.verdict) + '</span>' +
        '<div class="pmeta num">$' + r.usd_per_hour.toFixed(0) + '/h · ' + money(r.capital_usd) + ' · ' + r.farm_weeks + ' wks</div></td></tr>';
    }).join('');
    return '<table class="board"><thead><tr><th>#</th><th>Protocol — click any row for its farm plan</th>' +
      '<th class="r">Implied launch value</th><th class="r hide-m">TVL × peers</th><th class="r hide-m">7d TVL</th>' +
      '<th class="r">Readiness</th><th class="r hide-m">Farm EV</th><th class="r">Verdict</th></tr></thead>' +
      '<tbody>' + body + '</tbody></table>';
  }

  // ---------- detail drawer ----------
  function detailHtml(r) {
    function brow(label, frac, amt) {
      return '<div class="brow"><span>' + label + '</span><span class="track"><span class="fill" style="display:block;width:' +
        Math.max(2, Math.min(100, frac * 100)).toFixed(1) + '%"></span></span><span class="amt num">' + amt + '</span></div>';
    }
    function kv(k, v) { return '<div><div class="k">' + k + '</div><div class="v num">' + v + '</div></div>'; }
    return '<div class="scrim" data-close="1"></div><aside class="drawer" role="dialog" aria-label="' + esc(r.name) + ' detail">' +
      '<button class="close" data-close="1">Close ✕</button>' +
      '<div class="eyebrow">#' + r.rank + ' · ' + (r.watchlist ? 'Watchlist floor' : 'Early — below the watchlist floor') + '</div>' +
      '<h2>' + esc(r.name) + '</h2><div class="cat">' + esc(r.category) + ' · ' + esc(r.chains.join(', ')) + '</div>' +
      '<div class="bigval num">' + money(r.implied_value_usd) + '<small>implied launch value (FDV at peer multiples)</small></div>' +
      '<div class="kv">' +
      kv('TVL', money(r.tvl_usd)) + kv('Peer multiple', '×' + r.multiple.toFixed(3) + ' (' + peerWord(r.peer_count) + ')') +
      kv('Readiness', r.readiness + ' / 100') + kv('Verdict', esc(r.verdict)) +
      kv('Implied interval (10–90%)', money(r.implied_lo_usd) + ' – ' + money(r.implied_hi_usd)) +
      kv('Rank interval (bootstrap)', '#' + r.rank_lo + ' – #' + r.rank_hi) +
      kv('Community pool @5%', money(r.community_pool_usd)) + kv('Value per $1k farmed', money(r.value_per_1k_usd)) +
      kv('Expected allocation', money(r.expected_alloc_usd) + ' @ readiness ' + r.readiness) +
      kv('Farm pay', '$' + r.usd_per_hour.toFixed(1) + '/hour · ' + r.farm_hours + 'h plan') +
      kv('Suggested capital', money(r.capital_usd)) + kv('Plan length / cost', r.farm_weeks + ' wks · ~$' + r.est_cost_usd) +
      kv('Running without a token', ageText(r)) + kv('7-day TVL change', r.change_7d === null ? 'unreported' : (r.change_7d > 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') +
      '</div>' +
      '<h3>Why this number — factor breakdown</h3><div class="breakdown">' +
      brow('TVL base', Math.log10(r.tvl_usd) / 10, money(r.tvl_usd)) +
      brow('× peer multiple', r.multiple / 1.6, '×' + r.multiple.toFixed(3)) +
      brow('× momentum (7d)', (r.momentum_factor - 0.8) / 0.4, '×' + r.momentum_factor.toFixed(3)) +
      brow('× age, no token', (r.age_factor - 0.8) / 0.4, '×' + r.age_factor.toFixed(3)) +
      brow('× chain breadth', (r.breadth_factor - 0.95) / 0.15, '×' + r.breadth_factor.toFixed(3)) +
      '</div>' +
      '<p class="note">Readiness is the fitted launch-odds probability ×100 (logistic + extra-trees ensemble, held-out AUC shown above). Pre-token rows score low in absolute terms because the snapshot label is "records a token today"; readiness ranks how launch-like a protocol looks versus launched peers. ' +
      'Value per $1k assumes a 5%-of-FDV community pool and farmers parking ~10% of TVL — a planning yardstick, not a forecast.</p>' +
      '<h3>Farm plan — ' + money(r.capital_usd) + ', ' + r.farm_weeks + ' weeks, ~$' + r.est_cost_usd + ' all-in cost</h3>' +
      '<ol class="steps">' + r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>' +
      '<p class="note">Slug ' + esc(r.slug) + ' · listed ' + esc(r.listed_at || 'unreported') +
      ' · snapshot ' + esc(R.as_of) + '. Always verify a points programme exists in the protocol\'s own app before depositing; never farm with funds you cannot afford to lock.</p>' +
      '</aside>';
  }

  // ---------- render + wiring ----------
  function render() {
    var list = visibleRows();
    var selected = rows.filter(function (r) { return r.slug === state.selected; })[0];
    app.innerHTML =
      '<div class="wrap">' +
      '<header class="top"><div><div class="eyebrow">Token Launch Radar · snapshot ' + esc(R.as_of) + '</div>' +
      '<h1>Tokens that don\'t exist yet,<br>priced <span class="glow">before they launch.</span></h1>' +
      '<p class="lede">All ' + R.universe + ' protocols in the sealed DefiLlama snapshot accounted for: ' + R.live_peers +
      ' live peers price the multiples, <b>' + rows.length + ' pre-token protocols ranked</b> by implied launch value at ' +
      'size-adjusted peer multiples — each with a bootstrap rank interval, a costed $/hour farm verdict, and a concrete farm plan. ' +
      'Held-out check: pricing live peers blind lands <b>' + R.validation.pricing_within_3x_pct + '% within 3×</b> of actual market cap; ' +
      'launch propensity AUC ' + R.validation.propensity_auc_cv.toFixed(2) + '.</p></div>' +
      '<div class="radar-badge"><div class="sweep"></div><div><div class="big num">' + rows.length + ' blips</div>' +
      '<div class="small">' + R.watchlist_size + ' on the watchlist floor · ' + (rows.length - R.watchlist_size) + ' found early<br>' +
      'of ' + R.universe + ' protocols scanned</div></div></div></header>' +
      '<div class="stats">' +
      stat('Unlaunched value tracked', money(totalImplied), 'sum of implied launch values', 'mint') +
      stat('Pre-token TVL', money(totalTvl), 'capital already parked tokenless') +
      stat('Global peer multiple', '×' + R.global_multiple.toFixed(2), 'median mcap/TVL, ' + R.live_peers + ' live peers') +
      stat('Farm now', farmNow, 'readiness ≥28 and ≥$10/hour', 'mint') +
      stat('Held-out pricing', R.validation.pricing_within_3x_pct + '% in 3×', R.validation.pricing_folds + '-fold CV, ' + R.validation.pricing_n + ' live peers', 'amber') +
      '</div>' +
      podium() +
      validationPanel() +
      controls() +
      '<div id="board-slot">' + boardHtml(list) + '</div>' +
      '<div class="grid">' + methodology() + '<div style="display:grid;gap:14px">' + categoryPanel() + scatter() + '</div></div>' +
      '<footer>Source: ' + esc(R.source) + '. Board computed by main.ts (Node 22) from the sealed snapshot; ' +
      're-running it on a fresher snapshot re-ranks every row, which is how the radar catches future launches early. ' +
      'Implied values are this entry\'s model claim, not financial advice and not a promise that any token will launch.</footer>' +
      '</div>' + (selected ? detailHtml(selected) : '');
    app.setAttribute('aria-busy', 'false');
    var showing = document.getElementById('showing');
    if (showing) {
      showing.innerHTML = 'Showing <b>' + list.length + '</b> of ' + rows.length + ' protocols' +
        (state.category !== 'All' ? ' · ' + esc(state.category) : '') +
        (state.chain !== 'All' ? ' · ' + esc(state.chain) : '') +
        (state.segment !== 'all' ? ' · ' + state.segment : '');
    }
    wire();
  }

  function wire() {
    var search = document.getElementById('f-search');
    if (search) search.addEventListener('input', function () {
      state.search = search.value;
      var list = visibleRows();
      document.getElementById('board-slot').innerHTML = boardHtml(list);
      document.getElementById('showing').innerHTML = 'Showing <b>' + list.length + '</b> of ' + rows.length + ' protocols';
      wireRows();
    });
    var cat = document.getElementById('f-cat');
    if (cat) cat.addEventListener('change', function () { state.category = cat.value; render(); });
    var chain = document.getElementById('f-chain');
    if (chain) chain.addEventListener('change', function () { state.chain = chain.value; render(); });
    var sort = document.getElementById('f-sort');
    if (sort) sort.addEventListener('change', function () { state.sort = sort.value; render(); });
    var ready = document.getElementById('f-ready');
    if (ready) ready.addEventListener('input', function () {
      state.minReady = Number(ready.value);
      document.getElementById('ready-val').textContent = ready.value;
      var list = visibleRows();
      document.getElementById('board-slot').innerHTML = boardHtml(list);
      document.getElementById('showing').innerHTML = 'Showing <b>' + list.length + '</b> of ' + rows.length + ' protocols';
      wireRows();
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-seg]'), function (b) {
      b.addEventListener('click', function () { state.segment = b.getAttribute('data-seg'); render(); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-cat]'), function (b) {
      b.addEventListener('click', function () {
        state.category = b.getAttribute('data-cat'); render();
        var slot = document.getElementById('board-slot');
        if (slot) slot.scrollIntoView({ behavior: 'smooth' });
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (b) {
      b.addEventListener('click', function () { state.selected = null; render(); });
    });
    wireRows();
  }
  function wireRows() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-open]'), function (el) {
      el.addEventListener('click', function () { state.selected = el.getAttribute('data-open'); render(); });
    });
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && state.selected) { state.selected = null; render(); }
  });

  render();
  // Deep links: ?cat=Lending#board lands on the filtered board, ?detail=<slug>
  // opens that protocol's farm plan — a filtered view is a shareable URL.
  if (location.hash === '#board') {
    var slot = document.querySelector('.controls');
    if (slot) {
      document.documentElement.style.scrollBehavior = 'auto';
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { slot.scrollIntoView(); });
      });
    }
  }
})();
