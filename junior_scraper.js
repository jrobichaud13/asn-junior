/**
 * ASN junior hockey scraper (Puppeteer): MHL and QMJHL
 * Reads the PUBLIC score pages the way a visitor's browser sees them (no league access key is used).
 *   MHL   : https://www.themhl.ca/stats/daily-schedule/<date>, /stats/standings, /stats/game-summary/<id>
 *   QMJHL : https://chl.ca/lhjmq/scores/<date>, /lhjmq/gamecentre/<id>
 * Output: mhl.json, qmjhl.json  (same field names as grayjay.json / ryna.json)  and  box/<id>.json  (one file per game)
 * Run:  npm i puppeteer   then   node junior_scraper.js
 * Be gentle: one page at a time, short pauses, a few days of games per run, box scores only for recent games.
 */
let puppeteer; // loaded in main() so the parsers can be tested without it
const fs = require('fs');

const SITE = 'https://atlanticsportsnetwork.ca/asn/data';   // where the live files are (to keep older games)
const BACK_DAYS = 3, AHEAD_DAYS = 7, FIRST_RUN_BACK = 14;    // scores window; first run reaches back further
const BOX_BACK_DAYS = 2, BOX_MISSING_BACK_DAYS = 14, MAX_BOX_PER_RUN = 25;   // refresh recent games; fill in any missing box score up to 14 days back
// QMJHL: chl.ca (Cloudflare) refuses automated visitors (403 / "verifying you are not a bot"), so this stays OFF
// until the CHL / its data provider gives permission or a feed. Set to true only after that.
const QM_ON = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ───────── dates (Atlantic time) ─────────
function halifaxToday() { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Halifax' }).format(new Date()); }
function addDays(ymd, n) { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function range(a, b) { const out = []; for (let d = a; d <= b; d = addDays(d, 1)) out.push(d); return out; }

async function getJson(url) {
  try { const r = await fetch(url + '?_=' + Date.now()); if (!r.ok) return null; return await r.json(); } catch (e) { return null; }
}

async function open(browser, url, readySel, readyFn, readyArg) {
  const page = await browser.newPage();
  // problems seen while the page loaded (query strings are cut off so no keys can end up in the public log)
  page.diag = { bad: [], errs: [] };
  const cut = u => u.replace(/\?.*$/, '').slice(0, 120);
  page.on('response', r => { if (r.status() >= 400) page.diag.bad.push(r.status() + ' ' + cut(r.url())); });
  page.on('requestfailed', r => page.diag.bad.push('failed ' + cut(r.url())));
  page.on('pageerror', e => page.diag.errs.push(String(e.message).slice(0, 150)));
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
  if (readyFn) { try { await page.waitForFunction(readyFn, { timeout: 15000 }, readyArg); } catch (e) {} }
  else if (readySel) { try { await page.waitForSelector(readySel, { timeout: 15000 }); } catch (e) {} }
  await sleep(600);
  return page;
}

// ═════════════════════════ MHL ═════════════════════════
const MHL = { code: 'MHL', name: 'Maritime Junior Hockey League', division: 'Junior A', region: 'Maritimes', base: 'https://www.themhl.ca', q: '?league=1&season=46&division=-1' };

// Runs in the page: reads every game on the daily schedule (the mobile block holds clean fields).
function mhlDayInPage() {
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  const blocks = document.querySelectorAll('[ng-show="respScheduleMobile"] .ht-sch-box');
  blocks.forEach(b => {
    const teams = [...b.querySelectorAll('.ht-mobile-sch-top .ht-mobile-team')];
    if (teams.length < 2) return;
    const tm = t => { const a = t.querySelector('.ht-team-name a'); const m = (a && a.getAttribute('href') || '').match(/roster\/(\d+)/);
      return { id: m ? +m[1] : null, abbr: clean(a && a.textContent), record: clean((t.querySelector('.ht-team-record') || {}).textContent) }; };
    const sc = [...b.querySelectorAll('.ht-mobile-score-box span')].map(s => clean(s.textContent));
    const venueSpans = [...b.querySelectorAll('.ht-venue span')].map(s => clean(s.textContent)).filter(Boolean);
    const periods = [];
    b.querySelectorAll('.ht-mobile-periods .ht-mobile-period-cols').forEach(c => {
      const h = clean((c.querySelector('.ht-period-header') || {}).textContent);
      const v = [...c.querySelectorAll('.ht-period-value')].map(s => clean(s.textContent));
      periods.push({ h, v });
    });
    const goals = [];
    b.querySelectorAll('.ht-game-sheet table').forEach(t => {
      const team = clean((t.querySelector('th') || {}).textContent);
      t.querySelectorAll('tr').forEach(tr => { const td = [...tr.querySelectorAll('td')].map(x => clean(x.textContent)); if (td.length >= 3) goals.push({ team, period: td[0], time: td[1], scorer: td[2] }); });
    });
    out.push({ id: b.getAttribute('id'), away: tm(teams[0]), home: tm(teams[1]),
      status: clean((b.querySelector('.ht-game-status') || {}).textContent),
      started: !!b.querySelector('.ht-mobile-score-box'),
      awayScore: sc[0] !== undefined ? sc[0] : null, homeScore: sc[2] !== undefined ? sc[2] : null,
      venue: venueSpans[0] || '', periods, goals });
  });
  const names = {};
  document.querySelectorAll('a[href*="/stats/roster/"]').forEach(a => { const m = (a.getAttribute('href') || '').match(/roster\/(\d+)/); const t = clean(a.textContent); if (m && t.length > 4) names[m[1]] = t; });
  return { games: out, names };
}

function parseMhlTime(status) {
  // scheduled games show a start time such as "7:00 pm AST"; return HH:MM:SS (Atlantic) or ''
  const m = status.match(/(\d{1,2}):(\d{2})\s*([ap]m)/i);
  if (!m) return '';
  let h = +m[1] % 12; if (/p/i.test(m[3])) h += 12;
  let min = m[2];
  if (/\b(EST|EDT|ET)\b/.test(status)) h += 1;
  return String(h).padStart(2, '0') + ':' + min + ':00';
}

async function scrapeMhl(browser, prev) {
  const today = halifaxToday();
  const prevGames = (prev && prev.games) || [];
  const from = addDays(today, prevGames.length ? -BACK_DAYS : -FIRST_RUN_BACK), to = addDays(today, AHEAD_DAYS);
  const games = [];
  let names = {}, okDays = 0;
  for (const day of range(from, to)) {
    const page = await open(browser, `${MHL.base}/stats/daily-schedule/${day}${MHL.q}`, '.ht-sch-box');
    let res = null;
    try { res = await page.evaluate(mhlDayInPage); } catch (e) { console.error('MHL day failed', day, e.message); }
    await page.close();
    if (!res) continue;
    okDays++;
    Object.assign(names, res.names);
    for (const g of res.games) {
      const fin = /^FINAL/i.test(g.status);
      games.push({
        id: 'mhl-' + g.id, gameNumber: String(g.id), date: day, time: fin ? '' : parseMhlTime(g.status), venue: g.venue,
        league: MHL.code, leagueName: MHL.name, division: MHL.division, region: MHL.region,
        awayTeam: g.away.id, homeTeam: g.home.id, awayAbbr: g.away.abbr, homeAbbr: g.home.abbr,
        awayRecord: g.away.record, homeRecord: g.home.record,
        awayScore: fin ? +g.awayScore : null, homeScore: fin ? +g.homeScore : null,
        status: fin ? 'final' : 'scheduled', live: g.started && !fin, statusText: g.status,
        gameUrl: `${MHL.base}/stats/game-summary/${g.id}`,
      });
    }
    await sleep(800);
  }
  if (!okDays) return null;
  // ids -> full names
  const full = id => names[id] || (prev && prev.teamNames && prev.teamNames[id]) || String(id);
  const teamNames = Object.assign({}, (prev && prev.teamNames) || {}, names);
  for (const g of games) { g.awayTeam = full(g.awayTeam); g.homeTeam = full(g.homeTeam); }

  // standings
  let standings = [];
  try {
    const page = await open(browser, `${MHL.base}/stats/standings`, 'table');
    standings = await page.evaluate(() => {
      const clean = s => (s || '').replace(/\s+/g, ' ').trim();
      const rows = [];
      document.querySelectorAll('table').forEach(t => {
        const head = [...t.rows[0].cells].map(c => clean(c.innerText).split(' ').pop());
        for (let i = 1; i < t.rows.length; i++) {
          const c = [...t.rows[i].cells].map(x => clean(x.innerText)); if (c.length < 10 || !/^\d+$/.test(c[0])) continue;
          const o = {}; head.forEach((h, k) => { o[h] = c[k]; }); o._team = c[1]; o._short = c[2]; rows.push(o);
        }
      });
      return rows;
    });
    await page.close();
  } catch (e) { console.error('MHL standings failed', e.message); }
  const n = v => (v === undefined || v === '' ? 0 : +v || 0);
  const stRows = standings.map(r => ({
    league: MHL.code, team: r._team, short: r._short, gp: n(r.GP), w: n(r.W), l: n(r.L), otw: n(r.OTW) + n(r.SOW), otl: n(r.OTL) + n(r.SOL),
    gf: n(r.GF), ga: n(r.GA), pts: n(r.PTS),
  })).sort((a, b) => b.pts - a.pts || a.gp - b.gp);

  // keep older games from the previous file
  const keep = prevGames.filter(g => g.date < from);
  const all = keep.concat(games).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
  return { scrapedAt: new Date().toISOString(), source: 'themhl.ca', leagues: [MHL.code], teamNames, games: all,
           standings: stRows.length ? stRows : ((prev && prev.standings) || []), skaters: [], goalies: [] };
}

// ── MHL box score (reads the page text; the layout is regular) ──
function parseMhlBox(text, title) {
  const L = text.split('\n').map(s => s.replace(/\u00a0/g, ' '));
  const num = v => (/^-?\d+$/.test((v || '').trim()) ? +v : 0);
  const mt = title.match(/^(.+?) @ (.+?) (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),/);
  const awayName = mt ? mt[1] : '', homeName = mt ? mt[2] : '';
  const find = re => L.findIndex(l => re.test(l));
  const box = { away: { name: awayName, short: '', score: 0 }, home: { name: homeName, short: '', score: 0 },
    periods: [], shots: { away: {}, home: {} }, powerplay: { away: {}, home: {} }, pim: { away: 0, home: 0 },
    goals: [], penalties: [], players: { away: [], home: [] }, goalies: { away: [], home: [] }, shootout: [], final: false };
  // header: scores
  const iFinal = find(/^(Final|Final OT|Final SO|Final \w+)$/i);
  if (iFinal > 1) { box.final = true; box.away.score = num(L[iFinal - 1]); box.home.score = num(L[iFinal + 1]); box.statusText = L[iFinal].trim(); }
  // team lines: "Scoring 1 2 3 Total PP" then two rows
  const iSc = find(/^Scoring\t1\t2/);
  if (iSc >= 0) {
    const cols = L[iSc].split('\t').slice(1);                    // 1,2,3,[OT],Total,PP
    const ti = cols.indexOf('Total');
    for (const [k, side] of [[1, 'away'], [2, 'home']]) {
      const c = L[iSc + k].split('\t'); const vals = c.slice(1);
      const per = vals.slice(0, ti).map(num);
      per.forEach((v, i) => { (box.periods[i] = box.periods[i] || { label: i < 3 ? ['1st', '2nd', '3rd'][i] : (i === 3 ? 'OT' : 'OT' + (i - 2)), away: 0, home: 0 })[side] = v; });
      box[side].score = (ti >= 0 && /^-?\d+$/.test((vals[ti] || '').trim())) ? +vals[ti] : per.reduce((a, b) => a + b, 0);   // final score = the Total column
      const pp = (vals[ti + 1] || '').match(/(\d+)\s*\/\s*(\d+)/);
      box.powerplay[side] = { goals: pp ? +pp[1] : 0, opps: pp ? +pp[2] : 0 };
    }
  }
  const iSh = find(/^Shots\t1\t2/);
  if (iSh >= 0) {
    const cols = L[iSh].split('\t').slice(1), ti = cols.indexOf('Total');
    for (const [k, side] of [[1, 'away'], [2, 'home']]) {
      const v = L[iSh + k].split('\t').slice(1).map(num);
      box.shots[side] = { p1: v[0] || 0, p2: v[1] || 0, p3: v[2] || 0, ot: ti > 3 ? v.slice(3, ti).reduce((a, b) => a + b, 0) : 0, total: v[ti] || 0 };
    }
  }
  // players
  const sides = [[awayName, 'away'], [homeName, 'home']];
  for (const [nm, side] of sides) {
    const i0 = L.findIndex((l, i) => l.trim() === nm && /^#\t/.test(L[i + 1] || ''));
    if (i0 < 0) continue;
    let i = i0 + 2;
    for (; i < L.length && !/^#\t/.test(L[i]); i++) {
      const c = L[i].split('\t'); if (c.length < 7) break;
      const g = num(c[4]), a = num(c[5]);
      box.players[side].push({ num: num(c[0]), name: c[2].trim(), pos: c[3].trim(), g, a, pts: g + a, pim: num(c[6]) });
    }
    if (/^#\t\tGoalie/.test(L[i] || '')) {
      for (i++; i < L.length; i++) {
        const c = L[i].split('\t'); if (c.length < 8 || !/^\d+$/.test(c[0])) break;
        const shots = num(c[5]), sv = num(c[6]), ga = num(c[3]);
        if (!c[4] && !shots) continue;                                   // goalie who did not play
        box.goalies[side].push({ num: num(c[0]), name: c[2].trim(), min: c[4], shots, ga, sv, svpct: shots > 0 ? Math.round(sv / shots * 1000) / 1000 : null, decision: '', so: ga === 0 && shots > 0 && c[4] === '60:00' });
      }
    }
  }
  // scoring summary and penalties
  const iGoals = L.findIndex(l => l.trim() === 'Scoring' && /^1st/.test((L[L.indexOf(l) + 1] || '')));
  const iPens = L.findIndex(l => l.trim() === 'Penalties');
  const pLabel = s => s.replace(/\s+/g, '');
  const abbrs = [];
  function sideOf(abbr) {
    if (!abbrs.includes(abbr)) abbrs.push(abbr);
    const a = awayName.slice(0, 3).toUpperCase(), h = homeName.slice(0, 3).toUpperCase();
    if (abbr.slice(0, 3) === a && abbr.slice(0, 3) !== h) return 'away';
    if (abbr.slice(0, 3) === h && abbr.slice(0, 3) !== a) return 'home';
    return abbrs.indexOf(abbr) === 0 ? 'away' : 'home';
  }
  if (iGoals >= 0) {
    let per = 1;
    for (let i = iGoals + 1; i < (iPens > iGoals ? iPens : L.length); i++) {
      const l = L[i].trim(); if (!l) continue;
      const pm = l.match(/^(1st|2nd|3rd|OT|\dOT|SO)$/i);
      if (pm) { per = ({ '1ST': 1, '2ND': 2, '3RD': 3 })[pm[1].toUpperCase()] || (/^SO/i.test(l) ? 5 : 4); continue; }
      const m = L[i].match(/^(\d+:\d+)\t(\w+)\t(.+?) \((\d+)\)(?: ASST: (.*?))?((?: \((?:PP|SH|EN|PS)\))*)\s*$/);
      if (!m) continue;
      const assists = (m[5] || '').split(/\),\s*/).map(s => s.replace(/\)$/, '').replace(/\s*\(\d+$/, '').trim()).filter(Boolean).map(name => ({ num: null, name }));
      box.goals.push({ period: per, periodLabel: per <= 3 ? ['', '1st', '2nd', '3rd'][per] : 'OT', time: m[1], team: sideOf(m[2]), num: null, name: m[3].trim(), assists,
        pp: /PP/.test(m[6]), sh: /SH/.test(m[6]), en: /EN/.test(m[6]), gw: false, ps: /PS/.test(m[6]) });
    }
  }
  if (iPens >= 0) {
    let per = 1;
    for (let i = iPens + 1; i < L.length; i++) {
      const l = L[i].trim(); if (!l) continue;
      const pm = l.match(/^(1st|2nd|3rd|OT)$/i);
      if (pm) { per = ({ '1ST': 1, '2ND': 2, '3RD': 3 })[pm[1].toUpperCase()] || 4; continue; }
      const m = L[i].match(/^(\d+:\d+)\t(\w+)\t(.+?), (.+?) - [\w ]+?, (\d+) min/);
      if (!m) continue;
      const side = sideOf(m[2]);
      box.penalties.push({ period: per, periodLabel: per <= 3 ? ['', '1st', '2nd', '3rd'][per] : 'OT', time: m[1], team: side, num: null, name: m[3].trim(), infraction: m[4].trim(), minutes: +m[5] });
      box.pim[side] += +m[5];
    }
  }
  return box;
}

async function mhlBox(browser, g, prevBox) {
  const page = await open(browser, g.gameUrl, 'table');
  let data = null;
  try {
    data = await page.evaluate(() => ({ title: document.title, text: document.body.innerText }));
  } catch (e) { console.error('box read failed', g.gameUrl, e.message); }
  await page.close();
  if (!data) return null;
  const b = parseMhlBox(data.text, data.title);
  if (!b.goals.length && !b.players.away.length && prevBox && prevBox.goals && prevBox.goals.length) return null;   // never replace a good box with an empty one
  return Object.assign({ id: g.id, gameId: g.gameNumber, league: g.league, leagueName: g.leagueName, division: g.division, gameUrl: g.gameUrl,
    date: g.date, time: (g.time || '').slice(0, 5), venue: g.venue, forfeit: false, clock: { period: 0, time: '' }, updatedAt: new Date().toISOString() }, b,
    { final: g.status === 'final' || b.final });
}

// ═════════════════════════ QMJHL ═════════════════════════
const QM = { code: 'QMJHL', name: 'Quebec Maritimes Junior Hockey League', division: 'Major Junior', region: 'Quebec/Maritimes', base: 'https://chl.ca/lhjmq' };
// short code shown on the page -> name. A code not in this list is shown as it appears.
const QM_NAMES = {
  Hal: 'Halifax Mooseheads', Mon: 'Moncton Wildcats', Cha: 'Charlottetown Islanders', Cap: 'Cape Breton Eagles', SNB: 'Saint John Sea Dogs',
  NFL: 'Newfoundland Regiment', Que: 'Quebec Remparts', BLB: 'Blainville-Boisbriand Armada', Dru: 'Drummondville Voltigeurs', VdO: "Val-d'Or Foreurs",
  BaC: 'Baie-Comeau Drakkar', Rou: 'Rouyn-Noranda Huskies', Gat: 'Gatineau Olympiques', Chi: 'Chicoutimi Saguenéens', Rim: 'Rimouski Océanic',
  She: 'Sherbrooke Phoenix', Sha: 'Shawinigan Cataractes', Vic: 'Victoriaville Tigres', Aca: 'Acadie-Bathurst Titan', Acb: 'Acadie-Bathurst Titan',
};

function qmDayInPage() {
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  const out = [];
  document.querySelectorAll('table').forEach(t => {
    const head = [...t.querySelectorAll('thead th')].map(x => clean(x.textContent));
    if (head.length < 7 || !/^(Final|\d{1,2}:\d{2})/i.test(head[0])) return;
    const rows = [...t.querySelectorAll('tbody tr')].map(tr => {
      const a = tr.querySelector('th a'); const m = ((a && a.getAttribute('href')) || '').match(/roster\/(\d+)/);
      const img = tr.querySelector('th img');
      return { abbr: clean(a && a.textContent), id: m ? +m[1] : null, logo: img ? img.getAttribute('src') : '', cells: [...tr.querySelectorAll('td')].map(x => clean(x.textContent)) };
    });
    if (rows.length < 2) return;
    // the "PAGE DU MATCH" link follows the table
    let link = '', el = t.nextElementSibling, hops = 0;
    while (el && hops++ < 6) { const a = el.matches('a') ? el : el.querySelector('a'); if (a && /gamecentre/.test(a.getAttribute('href') || '')) { link = a.getAttribute('href'); break; } if (el.tagName === 'TABLE') break; el = el.nextElementSibling; }
    if (!link) { const p = t.parentElement && t.parentElement.querySelector('a[href*="gamecentre"]'); if (p) link = p.getAttribute('href'); }
    out.push({ status: head[0], cols: head.slice(1), rows, link });
  });
  return out;
}

// Runs in the page: true once game tables are drawn, or once the page's list of game days is drawn and this day is not in it
function qmReady(day) {
  const hasGame = [...document.querySelectorAll('table thead th')].some(th => /^(Final|\d{1,2}:\d{2})/i.test(th.textContent.trim()));
  if (hasGame) return true;
  const txt = document.body.innerText;
  return /\d{4}-\d{2}-\d{2}, [^\n(]+\(\d+ (Parties|Games)\)/.test(txt) && !txt.includes(day + ',');
}

function qmTime(status) {
  const m = status.match(/^(\d{1,2}):(\d{2})\s*(HN[AE])?/i);
  if (!m) return '';
  let h = +m[1]; if (/HNE/i.test(m[3] || '')) h += 1;           // Eastern time -> Atlantic
  return String(h % 24).padStart(2, '0') + ':' + m[2] + ':00';
}
const qmName = r => QM_NAMES[r.abbr] || r.abbr;

async function scrapeQm(browser, prev) {
  const today = halifaxToday();
  const prevGames = (prev && prev.games) || [];
  const from = addDays(today, prevGames.length ? -BACK_DAYS : -FIRST_RUN_BACK), to = addDays(today, AHEAD_DAYS);
  const games = [];
  let okDays = 0, diagShown = 0;
  for (const day of range(from, to)) {
    const page = await open(browser, `${QM.base}/scores/${day}`, null, qmReady, day);
    let res = null;
    try { res = await page.evaluate(qmDayInPage); } catch (e) { console.error('QMJHL day failed', day, e.message); }
    if (res && !res.length && page.diag.bad.some(x => /^403 .*chl\.ca/.test(x))) {
      console.error(`QMJHL ${day}: chl.ca is refusing automated visitors (403) - stopping, not retrying`);
      await page.close(); return null;
    }
    if (res && !res.length && diagShown < 2) {     // nothing found: say why in the log (first two days only)
      diagShown++;
      try {
        const info = await page.evaluate(() => ({ title: document.title, tables: document.querySelectorAll('table').length, text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 300) }));
        console.log(`QMJHL ${day}: no game tables. title="${info.title}" tables=${info.tables}`);
        console.log('  page text: ' + info.text);
        console.log('  load problems: ' + (page.diag.bad.filter(x => /chl\.ca|leaguestat|hockeytech|fanreach/i.test(x)).slice(0, 8).join(' | ') || 'none'));
        console.log('  script errors: ' + (page.diag.errs.slice(0, 4).join(' | ') || 'none'));
      } catch (e) {}
    }
    await page.close();
    if (!res) continue;
    okDays++;
    for (const g of res) {
      const fin = /^Final/i.test(g.status);
      const idm = (g.link || '').match(/gamecentre\/(\d+)/);
      if (!idm) continue;
      const [a, h] = g.rows;
      const ti = g.cols.indexOf('T');
      games.push({
        id: 'qmjhl-' + idm[1], gameNumber: idm[1], date: day, time: fin ? '' : qmTime(g.status), venue: '',
        league: QM.code, leagueName: QM.name, division: QM.division, region: QM.region,
        awayTeam: qmName(a), homeTeam: qmName(h), awayAbbr: a.abbr, homeAbbr: h.abbr, awayTid: a.id, homeTid: h.id, awayLogo: a.logo, homeLogo: h.logo,
        awayScore: fin ? +a.cells[ti] : null, homeScore: fin ? +h.cells[ti] : null,
        status: fin ? 'final' : 'scheduled', statusText: g.status.trim(),
        gameUrl: `${QM.base}/gamecentre/${idm[1]}`,
      });
    }
    await sleep(800);
  }
  if (!okDays) return null;
  const keep = prevGames.filter(g => g.date < from);
  const all = keep.concat(games).sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || '')));
  return { scrapedAt: new Date().toISOString(), source: 'chl.ca/lhjmq', leagues: [QM.code], games: all,
           standings: (prev && prev.standings) || [], skaters: [], goalies: [] };
}

// ── QMJHL box score: the game page is in French; read the text sections ──
function parseQmBox(text, g) {
  const L = text.split('\n').map(s => s.replace(/\u00a0/g, ' '));
  const num = v => (/^-?\d+$/.test((v || '').trim()) ? +v : 0);
  const box = { away: { name: g.awayTeam, short: g.awayAbbr, score: g.awayScore || 0 }, home: { name: g.homeTeam, short: g.homeAbbr, score: g.homeScore || 0 },
    periods: [], shots: { away: {}, home: {} }, powerplay: { away: {}, home: {} }, pim: { away: 0, home: 0 },
    goals: [], penalties: [], players: { away: [], home: [] }, goalies: { away: [], home: [] }, shootout: [], final: g.status === 'final' };
  const sideOfAbbr = a => (a === g.awayAbbr ? 'away' : 'home');
  const iBut = L.findIndex(l => l.trim() === 'BUTS');
  const iTeams = L.findIndex((l, i) => i > iBut && /^Équipes\t1re/.test(l));
  if (iTeams >= 0) {
    const cols = L[iTeams].split('\t').slice(1), ti = cols.indexOf('T');
    for (const k of [1, 2]) {
      const c = L[iTeams + k].split('\t'); const side = sideOfAbbr(c[0]); const v = c.slice(1).map(num);
      v.slice(0, ti).forEach((x, i) => { (box.periods[i] = box.periods[i] || { label: i < 3 ? ['1st', '2nd', '3rd'][i] : (i === 3 ? 'OT' : 'SO'), away: 0, home: 0 })[side] = x; });
    }
  }
  const iShots = L.findIndex(l => /^LANCERS AU BUT/.test(l));
  if (iShots >= 0) {
    const cols = L[iShots + 1].split('\t').slice(1), ti = cols.indexOf('Total');
    for (const k of [2, 3]) {
      const c = L[iShots + k].split('\t'); const side = sideOfAbbr(c[0]); const v = c.slice(1).map(num);
      box.shots[side] = { p1: v[0] || 0, p2: v[1] || 0, p3: v[2] || 0, ot: ti > 3 ? v.slice(3, ti).reduce((x, y) => x + y, 0) : 0, total: v[ti] || 0 };
    }
  }
  const iAN = L.findIndex(l => /^AN\tFOW/.test(l));
  if (iAN >= 0) for (const [k, side] of [[1, 'away'], [2, 'home']]) {
    const m = (L[iAN + k] || '').match(/^(\d+)\/(\d+)/); box.powerplay[side] = { goals: m ? +m[1] : 0, opps: m ? +m[2] : 0 };
  }
  // goals: each is "BUT / #95 Name (12) marqué. Aides: #77 A, #18 B[AVANTAGE NUMÉRIQUE...] / 1re 5:04"
  const iGoalsStart = L.findIndex(l => l.trim() === 'BUTS' && L.indexOf(l) > iBut) ;
  const iPen = L.findIndex(l => l.trim() === 'PUNITIONS');
  const goalLines = L.slice(iBut + 1, iPen > 0 ? iPen : L.length);
  const perOf = s => (/^1/.test(s) ? 1 : /^2/.test(s) ? 2 : /^3/.test(s) ? 3 : /^(PR|OT)/i.test(s) ? 4 : 5);
  for (let i = 0; i < goalLines.length; i++) {
    const m = goalLines[i].match(/^#(\d+) (.+?) \((\d+)\) marqué\.(?: Aides: (.*?))?(AVANTAGE NUMÉRIQUE|EN DÉSAVANTAGE NUMÉRIQUE)?(FILET DÉSERT)?(BUT GAGNANT)?(BUT D'ASSURANCE)?\s*$/);
    if (!m) continue;
    const t = (goalLines[i + 1] || '').match(/^(1re|2e|3e|PR|\w+)\s+(\d+:\d+)/); if (!t) continue;
    const assists = (m[4] || '').split(/,\s*(?=#)/).map(s => s.trim().replace(/^#(\d+)\s+/, (x, n) => '').trim()).filter(Boolean).map(name => ({ num: null, name }));
    const p = perOf(t[1]);
    box.goals.push({ period: p, periodLabel: p <= 3 ? ['', '1st', '2nd', '3rd'][p] : 'OT', time: t[2], team: null, num: +m[1], name: m[2], assists, pp: !!m[5] && /^AVANT/.test(m[5]), sh: !!m[5] && /^EN DÉS/.test(m[5]), en: !!m[6], gw: !!m[7], ps: false });
  }
  return box;
}

// Runs in the page: goals and penalties come with the team's logo (its id says which team).
function qmPlaysInPage() {
  const clean = x => (x || '').replace(/\s+/g, ' ').trim();
  const tid = el => { const i = el.querySelector('img.logo'); const m = ((i && i.getAttribute('src')) || '').match(/logos\/(\d+)/); return m ? +m[1] : null; };
  const inFirstPane = sel => { const all = [...document.querySelectorAll(sel)]; if (!all.length) return all; const pane = all[0].closest('.tab-pane, .container-fluid, main'); return all.filter(x => x.closest('.tab-pane, .container-fluid, main') === pane); };
  const goals = inFirstPane('.goal').map(e => {
    const d = e.querySelector('.goal-description'); const links = [...d.querySelectorAll('a')].map(a => clean(a.textContent));
    const spans = [...d.querySelectorAll('span')].map(x => clean(x.textContent));
    const num = (spans[0] || '').match(/#(\d+)/);
    const nums = [...d.innerText.matchAll(/#(\d+)/g)].map(m => +m[1]);
    return { tid: tid(e), num: num ? +num[1] : null, nums, name: links[0] || '', assists: links.slice(1), text: clean(d.innerText), time: clean(((e.querySelector('.goal-time') || {}).innerText || '').replace('+/-', '')) };
  });
  const pens = inFirstPane('.penalty').map(e => {
    const d = e.querySelector('.penalty-description'); const a = d.querySelector('a');
    const tags = [...d.querySelectorAll('.penalty-tag')].map(x => clean(x.textContent));
    const tail = [...d.querySelectorAll(':scope > span:not(.penalty-tag)')].map(x => clean(x.textContent));
    return { tid: tid(e), num: ((tail[0] || '').match(/#(\d+)/) || [])[1] || null, name: a ? clean(a.textContent) : '', infraction: tail[tail.length - 1] || '', tags, time: clean((e.querySelector('.penalty-time') || {}).textContent) };
  });
  return { text: (document.querySelector('main') || document.body).innerText, goals, pens };
}

async function qmBox(browser, g, prevBox) {
  const page = await open(browser, g.gameUrl, null);
  try { await page.waitForFunction(() => document.querySelectorAll('.goal').length > 0 || /Pas de/.test(document.body.innerText), { timeout: 15000 }); } catch (e) {}
  let data = null;
  try { data = await page.evaluate(qmPlaysInPage); } catch (e) { console.error('QMJHL box read failed', g.gameUrl, e.message); }
  await page.close();
  if (!data) return null;
  const b = parseQmBox(data.text, g);
  const sideOf = tid => (tid === g.awayTid ? 'away' : tid === g.homeTid ? 'home' : null);
  const per = t => { const m = (t || '').match(/^(\S+)\s+(\d+):(\d+)/); const p = !m ? 1 : /^1/.test(m[1]) ? 1 : /^2/.test(m[1]) ? 2 : /^3/.test(m[1]) ? 3 : 4; return [p, m ? m[2] + ':' + m[3] : '']; };
  b.goals = data.goals.map(x => { const [p, tm] = per(x.time);
    return { period: p, periodLabel: p <= 3 ? ['', '1st', '2nd', '3rd'][p] : 'OT', time: tm, team: sideOf(x.tid) || 'home', num: x.num, name: x.name,
      assists: x.assists.map((n, i) => ({ num: x.nums[i + 1] || null, name: n })), pp: /AVANTAGE NUMÉRIQUE/i.test(x.text), sh: /DÉSAVANTAGE/i.test(x.text), en: /FILET DÉSERT/i.test(x.text), gw: /BUT GAGNANT/i.test(x.text), ps: false }; });
  b.penalties = data.pens.map(x => { const [p, tm] = per(x.time); const side = sideOf(x.tid) || 'home';
    const tag = x.tags.find(t => /\d+:\d+/.test(t)) || x.tags[0] || ''; const mins = (tag.match(/(\d+):/) || [])[1] ? +tag.match(/(\d+):/)[1] : (/inconduite/i.test(tag) ? 10 : 0);
    b.pim[side] += mins;
    return { period: p, periodLabel: p <= 3 ? ['', '1st', '2nd', '3rd'][p] : 'OT', time: tm, team: side, num: x.num ? +x.num : null, name: x.name, infraction: x.infraction + (x.tags[0] && !/\d/.test(x.tags[0]) ? ' (' + x.tags[0] + ')' : ''), minutes: mins }; });
  return Object.assign({ id: g.id, gameId: g.gameNumber, league: g.league, leagueName: g.leagueName, division: g.division, gameUrl: g.gameUrl,
    date: g.date, time: (g.time || '').slice(0, 5), venue: g.venue || '', forfeit: false, clock: { period: 0, time: '' }, updatedAt: new Date().toISOString(), partial: true }, b);
}

// ═════════════════════════ main ═════════════════════════
async function main() {
  puppeteer = require('puppeteer');
  fs.mkdirSync('box', { recursive: true });
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  let wrote = 0;
  try {
    const prevM = await getJson(SITE + '/mhl.json'), prevQ = await getJson(SITE + '/qmjhl.json');
    if (!prevM) console.log('(no previous mhl.json - first run)');
    if (!prevQ) console.log('(no previous qmjhl.json - first run)');
    const only = (process.env.ONLY || '').toLowerCase();       // 'qmjhl' or 'mhl' to test one league alone
    const m = only === 'qmjhl' ? null : await scrapeMhl(browser, prevM);
    const q = (only === 'mhl' || !QM_ON) ? null : await scrapeQm(browser, prevQ);
    if (m) { fs.writeFileSync('mhl.json', JSON.stringify(m, null, 2)); wrote++; console.log(`MHL: ${m.games.length} games, ${m.standings.length} standings rows`); }
    else if (only !== 'qmjhl') console.error('MHL: nothing read - not writing');
    if (q) { fs.writeFileSync('qmjhl.json', JSON.stringify(q, null, 2)); wrote++; console.log(`QMJHL: ${q.games.length} games`); }
    else if (QM_ON && only !== 'mhl') console.error('QMJHL: nothing read - not writing');
    else if (!QM_ON) console.log('QMJHL: switched off (waiting for permission from the CHL)');

    // box scores for games that have started in the last BOX_BACK_DAYS days
    const today = halifaxToday(), cutoff = addDays(today, -BOX_BACK_DAYS), cutoffMissing = addDays(today, -BOX_MISSING_BACK_DAYS);
    const due = [];
    for (const [data, fn] of [[m, mhlBox], [q, qmBox]]) {
      if (!data) continue;
      for (const g of data.games) if ((g.status === 'final' && g.date >= cutoffMissing) || g.live) due.push([g, fn]);   // finals, plus games under way
    }
    let done = 0;
    for (const [g, fn] of due) {
      if (done >= MAX_BOX_PER_RUN) break;
      const file = `box/${g.id}.json`;
      let old = null; try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {}
      if (!old) old = await getJson(`${SITE}/box/${g.id}.json`);
      const badScore = old && old.away && old.home && !old.away.score && !old.home.score && (old.periods || []).some(p => p.away || p.home);   // saved with a 0-0 score by mistake: read it again
      if (old && old.final && !badScore && (g.date < cutoff || (old.updatedAt && Date.now() - Date.parse(old.updatedAt) < 6 * 3600 * 1000))) continue;   // already saved: leave older games alone, refresh recent ones every 6 hours
      const b = await fn(browser, g, old);
      if (b) { fs.writeFileSync(file, JSON.stringify(b)); done++; console.log('box saved', g.id); }
      await sleep(1000);
    }
  } finally { await browser.close(); }
  if (!wrote) { console.error('Nothing was read - not uploading'); process.exit(1); }
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });

module.exports = { parseMhlBox, parseQmBox, parseMhlTime, qmTime };
