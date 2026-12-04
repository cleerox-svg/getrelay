// Sports cron / feed live-state tests. The important invariant: a
// "game starting" push must fire at FIRST PITCH, not during pregame.
// MLB's /linescore endpoint pre-populates currentInning=1 ("Top 1st")
// while a game is still in Preview/Warmup, so the feed must NOT treat
// currentInning > 0 as "the game is live" — it has to trust the
// schedule's abstractGameState. These tests pin that behavior.
import { beforeAll, describe, expect, it } from 'vitest';
import { fetchMock } from 'cloudflare:test';
import {
  fetchMlbForTeam,
  fetchMlbPrevious,
  parseMlbLeaders,
  pregameStartPassed,
  todayCacheMaxAge,
  withCacheControl,
} from '../src/sports';

const TOR = 141;

// Single-use interceptors (no .persist()) so one test's mock can't
// satisfy the next test's fetch. fetchMlbForTeam makes exactly one
// schedule call, plus one linescore call ONLY when the game is live.
function mockSchedule(game: object) {
  fetchMock
    .get('https://statsapi.mlb.com')
    .intercept({ path: (p) => p.startsWith('/api/v1/schedule') })
    .reply(200, { dates: [{ games: [game] }] }, {
      headers: { 'content-type': 'application/json' },
    });
}

function mockLinescore(body: object) {
  fetchMock
    .get('https://statsapi.mlb.com')
    .intercept({ path: (p) => p.includes('/linescore') })
    .reply(200, body, { headers: { 'content-type': 'application/json' } });
}

// A pregame linescore as MLB actually returns it: currentInning is
// already 1 (Top of the 1st) even though first pitch hasn't happened.
const PREGAME_LINESCORE = {
  currentInning: 1,
  inningHalf: 'Top',
  outs: 0,
  teams: { home: { runs: 0 }, away: { runs: 0 } },
};

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

describe('fetchMlbForTeam pregame/live gating', () => {
  it('stays "pre" for a Preview game even when the linescore says Top 1st', async () => {
    mockSchedule({
      gamePk: 700001,
      gameDate: '2026-08-07T22:10:00Z',
      gameType: 'R',
      status: { abstractGameState: 'Preview', detailedState: 'Pre-Game' },
      teams: {
        home: { team: { id: 141, name: 'Toronto Blue Jays', abbreviation: 'TOR' } },
        away: { team: { id: 143, name: 'Philadelphia Phillies', abbreviation: 'PHI' } },
      },
      linescore: PREGAME_LINESCORE,
      venue: { name: 'Rogers Centre' },
    });

    const game = await fetchMlbForTeam(String(TOR), '2026-08-07');
    expect(game).not.toBeNull();
    // The bug fired a "game starting" push here because status was 'live'.
    expect(game!.status).toBe('pre');
  });

  it('goes "live" and overlays the linescore once the schedule says Live', async () => {
    mockSchedule({
      gamePk: 700002,
      gameDate: '2026-08-07T22:10:00Z',
      gameType: 'R',
      status: { abstractGameState: 'Live', detailedState: 'In Progress' },
      teams: {
        home: { team: { id: 141, name: 'Toronto Blue Jays', abbreviation: 'TOR' } },
        away: { team: { id: 143, name: 'Philadelphia Phillies', abbreviation: 'PHI' } },
      },
      linescore: { currentInning: 3, inningHalf: 'Bottom', outs: 2 },
      venue: { name: 'Rogers Centre' },
    });
    mockLinescore({
      currentInning: 3,
      inningHalf: 'Bottom',
      outs: 2,
      teams: { home: { runs: 4 }, away: { runs: 2 } },
    });

    const game = await fetchMlbForTeam(String(TOR), '2026-08-07');
    expect(game).not.toBeNull();
    expect(game!.status).toBe('live');
    // Linescore overlay refines the numbers while genuinely live.
    expect(game!.homeTeam.score).toBe(4);
    expect(game!.awayTeam.score).toBe(2);
    expect(game!.statusDetail).toContain('Bot 3rd');
  });

  it('stays "final" for a completed game', async () => {
    mockSchedule({
      gamePk: 700003,
      gameDate: '2026-08-07T22:10:00Z',
      gameType: 'R',
      status: { abstractGameState: 'Final', detailedState: 'Final' },
      teams: {
        home: { team: { id: 141, name: 'Toronto Blue Jays', abbreviation: 'TOR' }, score: 5 },
        away: { team: { id: 143, name: 'Philadelphia Phillies', abbreviation: 'PHI' }, score: 3 },
      },
      linescore: { currentInning: 9, inningHalf: 'Bottom', outs: 3 },
      venue: { name: 'Rogers Centre' },
    });

    const game = await fetchMlbForTeam(String(TOR), '2026-08-07');
    expect(game).not.toBeNull();
    expect(game!.status).toBe('final');
  });
});

// The Sports response cache (caches.default + the browser HTTP cache)
// serves a pre/final snapshot. The trap: a snapshot cached while a game
// was still 'pre' kept being served after first pitch, freezing the card
// on "7:07 PM ET" while the push cron (which reads upstream directly)
// still sent live score alerts. pregameStartPassed is the guard that
// invalidates such a snapshot the moment the scheduled start passes.
describe('pregameStartPassed cache-staleness guard', () => {
  const now = Date.now();
  const HOUR = 60 * 60 * 1000;

  it('flags a pre-game whose start time has passed as stale', () => {
    expect(pregameStartPassed('pre', now - HOUR)).toBe(true);
  });

  it('keeps a pre-game that has not started yet cached', () => {
    expect(pregameStartPassed('pre', now + HOUR)).toBe(false);
  });

  it('never flags live or final snapshots (they are cached/no-stored on their own rules)', () => {
    expect(pregameStartPassed('live', now - HOUR)).toBe(false);
    expect(pregameStartPassed('final', now - HOUR)).toBe(false);
  });

  it('ignores a missing or zero start time', () => {
    expect(pregameStartPassed('pre', undefined)).toBe(false);
    expect(pregameStartPassed('pre', 0)).toBe(false);
  });
});

// The browser's HTTP cache can't be intercepted by the edge start-time
// bypass, so today's non-live TTL is clamped to never span first pitch.
describe('todayCacheMaxAge browser-TTL clamp', () => {
  const now = Date.now();

  it('returns the cap when no pre-game is pending', () => {
    expect(todayCacheMaxAge([], 30)).toBe(30);
  });

  it('caps a far-off pre-game at the ceiling, not its full countdown', () => {
    expect(todayCacheMaxAge([now + 3 * 60 * 60 * 1000], 30)).toBe(30);
  });

  it('clamps to the seconds remaining until an imminent first pitch', () => {
    const ttl = todayCacheMaxAge([now + 12_000], 30);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(12);
  });

  it('returns 0 once the start time has passed (no caching over a live game)', () => {
    expect(todayCacheMaxAge([now - 60_000], 30)).toBe(0);
  });

  it('takes the nearest pre-game across several pending starts', () => {
    const ttl = todayCacheMaxAge([now + 3 * 60 * 60 * 1000, now + 10_000], 30);
    expect(ttl).toBeLessThanOrEqual(10);
  });
});

// statsapi /stats/leaders returns `leagueLeaders` (the old parser read
// `leaderCategories`, the query-param name, and so produced zero MLB
// leaders). battingAverage also comes back once per stat group; only the
// hitting list is "Batting Avg".
describe('parseMlbLeaders', () => {
  const leader = (name: string, value: string, rank = 1) => ({
    rank,
    value,
    person: { fullName: name },
    team: { name: 'Toronto Blue Jays' },
  });

  it('reads leagueLeaders and keeps one hitting list per category', () => {
    const lists = parseMlbLeaders({
      leagueLeaders: [
        { leaderCategory: 'homeRuns', statGroup: 'hitting', leaders: [leader('Slugger', '45')] },
        { leaderCategory: 'battingAverage', statGroup: 'pitching', leaders: [leader('Pitcher', '.190')] },
        { leaderCategory: 'battingAverage', statGroup: 'hitting', leaders: [leader('Hitter', '.316')] },
        { leaderCategory: 'battingAverage', statGroup: 'catching', leaders: [leader('Catcher', '.250')] },
      ],
    });
    expect(lists.map((l) => l.category)).toEqual(['Home Runs', 'Batting Avg']);
    expect(lists[1]!.rows[0]).toEqual({
      rank: 1,
      name: 'Hitter',
      team: 'Toronto Blue Jays',
      value: '.316',
    });
    expect(lists.every((l) => l.league === 'MLB')).toBe(true);
  });

  it('caps each list at five rows and tolerates a garbage payload', () => {
    const many = Array.from({ length: 8 }, (_, i) => leader(`P${i}`, String(40 - i), i + 1));
    const lists = parseMlbLeaders({
      leagueLeaders: [{ leaderCategory: 'homeRuns', statGroup: 'hitting', leaders: many }],
    });
    expect(lists[0]!.rows).toHaveLength(5);
    expect(parseMlbLeaders(null)).toEqual([]);
    expect(parseMlbLeaders({ leaderCategories: [] })).toEqual([]);
  });
});

// In the MLB offseason the 14-day schedule window is empty, which left a
// followed MLB team with no card at all. fetchMlbPrevious now falls back
// to the team's previousSchedule (last games of the most recent season).
describe('fetchMlbPrevious offseason fallback', () => {
  const finalGame = (pk: number, date: string) => ({
    gamePk: pk,
    gameDate: `${date}T19:07:00Z`,
    officialDate: date,
    gameType: 'R',
    status: { abstractGameState: 'Final', detailedState: 'Final' },
    teams: {
      home: {
        team: { id: 141, name: 'Toronto Blue Jays', abbreviation: 'TOR' },
        leagueRecord: { wins: 77, losses: 85 },
        score: 5,
      },
      away: {
        team: { id: 139, name: 'Tampa Bay Rays', abbreviation: 'TB' },
        leagueRecord: { wins: 80, losses: 82 },
        score: 3,
      },
    },
    venue: { name: 'Rogers Centre' },
  });

  it('uses the 14-day window when it has a final (no fallback call)', async () => {
    fetchMock
      .get('https://statsapi.mlb.com')
      .intercept({ path: (p) => p.startsWith('/api/v1/schedule') })
      .reply(200, { dates: [{ date: '2026-08-05', games: [finalGame(800001, '2026-08-05')] }] }, {
        headers: { 'content-type': 'application/json' },
      });
    const g = await fetchMlbPrevious('141', '2026-08-07');
    expect(g?.id).toBe('800001');
  });

  it('falls back to the last final of the previous season when the window is empty', async () => {
    fetchMock
      .get('https://statsapi.mlb.com')
      .intercept({ path: (p) => p.startsWith('/api/v1/schedule') })
      .reply(200, { dates: [] }, { headers: { 'content-type': 'application/json' } });
    fetchMock
      .get('https://statsapi.mlb.com')
      .intercept({ path: (p) => p.startsWith('/api/v1/teams/141') && p.includes('previousSchedule') })
      .reply(
        200,
        {
          teams: [
            {
              id: 141,
              previousGameSchedule: {
                dates: [
                  { date: '2026-09-26', games: [finalGame(800010, '2026-09-26')] },
                  { date: '2026-09-27', games: [finalGame(800011, '2026-09-27')] },
                ],
              },
            },
          ],
        },
        { headers: { 'content-type': 'application/json' } },
      );
    const g = await fetchMlbPrevious('141', '2026-12-04');
    expect(g).not.toBeNull();
    expect(g!.id).toBe('800011');
    expect(g!.status).toBe('final');
    expect(g!.homeTeam.abbr).toBe('TOR');
    expect(g!.homeTeam.score).toBe(5);
    // Record comes from the side-level leagueRecord fallback.
    expect(g!.homeTeam.record).toBe('77-85');
  });

  it('returns null when neither source has a final', async () => {
    fetchMock
      .get('https://statsapi.mlb.com')
      .intercept({ path: (p) => p.startsWith('/api/v1/schedule') })
      .reply(200, { dates: [] }, { headers: { 'content-type': 'application/json' } });
    fetchMock
      .get('https://statsapi.mlb.com')
      .intercept({ path: (p) => p.startsWith('/api/v1/teams/141') })
      .reply(200, { teams: [{ id: 141 }] }, { headers: { 'content-type': 'application/json' } });
    expect(await fetchMlbPrevious('141', '2026-12-04')).toBeNull();
  });
});

// Cache API hits came back with the zone's Browser Cache TTL
// (max-age=14400); cached returns are re-wrapped with the intended value.
describe('withCacheControl', () => {
  it('overrides cache-control and keeps body, status and other headers', async () => {
    const cached = new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=14400' },
    });
    const out = withCacheControl(cached, 'public, max-age=30');
    expect(out.headers.get('cache-control')).toBe('public, max-age=30');
    expect(out.headers.get('content-type')).toBe('application/json');
    expect(out.status).toBe(200);
    expect(await out.json()).toEqual({ ok: true });
  });
});
