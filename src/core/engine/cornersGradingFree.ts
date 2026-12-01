// Grades corners_grading_queue from SoccerStats match pages (no API).
// Usage: npx ts-node src/core/engine/cornersGradingFree.ts [--write] [--max N]
import 'dotenv/config';
import * as cheerio from 'cheerio';
import { getDb } from '../database/db';
import { fetchViaFlare } from '../../scrapers/shared/flareFetch';

const LEAGUE_CODES: Record<string, string> = {
  'La Liga - Spain': 'spain', 'La Liga 2 - Spain': 'spain2', 'Bundesliga - Germany': 'germany',
  '2. Bundesliga - Germany': 'germany2', 'Turkey': 'turkey', 'Netherlands - Eredivisie': 'netherlands',
  'England League 1': 'england3', 'League 1': 'england3', 'England League 2': 'england4', 'League 2': 'england4',
  'Championship': 'england2', 'England Championship': 'england2', 'EPL': 'england', 'Serie A - Italy': 'italy',
  'K League 1': 'southkorea', 'Allsvenskan - Sweden': 'sweden', 'Superettan - Sweden': 'sweden2',
  'Czech Republic Liga': 'czechrepublic', 'Ukraine Premier League': 'ukraine', 'MLS': 'usa',
  'China Super League': 'china', 'Russia Premier League': 'russia', 'Premier League - Russia': 'russia',
  'Scotland Premiership': 'scotland', 'Brazil Série A': 'brazil', 'Brazil Serie A': 'brazil',
  'Brazil Série B': 'brazil2', 'Brazil Serie B': 'brazil2', 'Eliteserien - Norway': 'norway',
  'Ligue 1 - France': 'france', 'Croatia 1.HNL': 'croatia', 'Saudi Pro League': 'saudiarabia',
  'League of Ireland': 'ireland', 'Switzerland Super League': 'switzerland', 'Swiss Superleague': 'switzerland',
  'Veikkausliiga - Finland': 'finland', 'Ekstraklasa - Poland': 'poland', 'Poland Ekstraklasa': 'poland',
  'Denmark Superliga': 'denmark', 'Superliga - Denmark': 'denmark', 'Belgium First Division': 'belgium',
  'Bulgaria Professional League': 'bulgaria', 'Austrian Football Bundesliga': 'austria',
  'Austria Bundesliga': 'austria', 'Portugal - Liga Portugal': 'portugal',
};

const ABBREV: Record<string, string> = { utd: 'united', wed: 'wednesday', nottm: 'nottingham', qp: 'queens park' };
function norm(s: string): string {
  const t = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  return t.split(' ').map(w => ABBREV[w] ?? w).join(' ');
}
function same(a: string, b: string): boolean {
  const x = norm(a), y = norm(b);
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x));
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function evalSel(sel: string, hc: number, ac: number): boolean | null {
  const s = sel.trim(), total = hc + ac;
  const o = /^Over\s+([\d.]+)$/i.exec(s), u = /^Under\s+([\d.]+)$/i.exec(s);
  if (o) return total > parseFloat(o[1]);
  if (u) return total < parseFloat(u[1]);
  const w = s.toLowerCase();
  if (w === 'home') return hc > ac;
  if (w === 'away') return ac > hc;
  if (w === 'draw') return hc === ac;
  return null;
}

function parseCorners(html: string): { h: number; a: number } | null {
  const i = html.indexOf('<!-- Corners -->');
  if (i < 0) return null;
  const $ = cheerio.load(html.slice(i, i + 1500));
  const v = $('.match-stats-val').slice(0, 2).map((_, e) => parseInt($(e).text().trim(), 10)).get();
  return v.length === 2 && !isNaN(v[0]) && !isNaN(v[1]) ? { h: v[0], a: v[1] } : null;
}

export async function run(write: boolean, maxFetch: number): Promise<void> {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM corners_grading_queue WHERE status='pending' AND datetime(startTime) < datetime('now','-4 hours')`).all() as any[];
  const byLeague = new Map<string, any[]>();
  let noCode = 0;
  for (const r of rows) { const c = LEAGUE_CODES[r.league]; if (!c) { noCode++; continue; } if (!byLeague.has(c)) byLeague.set(c, []); byLeague.get(c)!.push(r); }
  const upd = db.prepare(`UPDATE corners_grading_queue SET status='graded', actualCorners=?, hit=?, brierScore=?, gradedAt=datetime('now') WHERE id=?`);
  const exp = db.prepare(`UPDATE corners_grading_queue SET status='unresolvable' WHERE id=?`);
  let graded = 0, pending = 0, expired = 0, fetches = 0, shown = 0;
  const now = Date.now();

  for (const [code, rs] of byLeague) {
    const recent = rs.filter(r => now - new Date(r.startTime).getTime() < 21 * 864e5);
    const pageCache = new Map<string, { h: number; a: number } | null>();
    let played: { ko: number; home: string; away: string; link: string }[] = [];
    let prefix = '';
    if (recent.length && fetches < maxFetch) {
      try {
        const html = await fetchViaFlare(`https://www.soccerstats.com/latest.asp?league=${code}`); fetches++;
        const $ = cheerio.load(html);
        const pm = /href="\/en-gb\/leagues\/([^"]+?)\/teams\//.exec(html);
        prefix = pm ? pm[1].split('/').slice(0, 3).join('/') : '';
        $('tr.played-row').each((_i, tr) => {
          const t = $(tr);
          const ko = new Date(((t.find('td.js-local-time').attr('data-kickoff') || '').trim()).replace(' ', 'T') + 'Z').getTime();
          const link = (t.find('a[href*="/matches/"]').first().attr('href') || '').replace(/^.*\/matches\//, '');
          const home = t.children('td').eq(1).text().replace(/\s+/g, ' ').trim();
          const away = t.children('td').eq(3).text().replace(/\s+/g, ' ').trim();
          if (!isNaN(ko) && link && home && away) played.push({ ko, home, away, link });
        });
      } catch (e: any) { console.log('league fetch failed', code, e.message); }
      await sleep(3000);
    }
    for (const r of rs) {
      const t = new Date(r.startTime).getTime();
      const p = played.find(x => Math.abs(x.ko - t) < 36 * 36e5 && same(x.home, r.homeTeam) && same(x.away, r.awayTeam));
      let res: { h: number; a: number } | null = null;
      if (p && prefix) {
        const url = encodeURI(`https://www.soccerstats.com/en-gb/leagues/${prefix}/matches/${p.link}`);
        if (!pageCache.has(url)) {
          if (fetches >= maxFetch) { pending++; continue; }
          try { pageCache.set(url, parseCorners(await fetchViaFlare(url))); } catch (e: any) { console.log('match fetch failed', url, e.message); pageCache.set(url, null); }
          fetches++; await sleep(3000);
          if (shown < 4 && pageCache.get(url)) { shown++; const c = pageCache.get(url)!; console.log(`CHECK: ${p.home} v ${p.away} | corners ${c.h}-${c.a} | ${url}`); }
        }
        res = pageCache.get(url) ?? null;
      }
      const won = res ? evalSel(r.targetSelection, res.h, res.a) : null;
      if (res && won !== null) {
        const h = won ? 1 : 0;
        if (write) upd.run(res.h + res.a, h, Math.pow(r.predictedProbability - h, 2), r.id);
        graded++;
      } else if (now - t > 30 * 864e5) { if (write) exp.run(r.id); expired++; } else pending++;
    }
  }
  console.log(`${write ? 'WROTE' : 'DRY RUN'}: graded=${graded} still_pending=${pending} marked_unresolvable=${expired} league_not_mapped=${noCode} fetches=${fetches}`);
}

if (require.main === module) {
  const mi = process.argv.indexOf('--max');
  run(process.argv.includes('--write'), mi > -1 ? parseInt(process.argv[mi + 1], 10) : 40)
    .then(() => process.exit(0)).catch(e => { console.error('Fatal:', e.message); process.exit(1); });
}
