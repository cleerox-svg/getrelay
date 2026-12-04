import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Block,
  BlockTitle,
  List,
  ListItem,
  Navbar,
  NavbarBackLink,
  Page,
} from 'konsta/react';
import { PillToggle } from '../components/PillToggle';
import { api } from '../lib/api';
import { useStore } from '../lib/store';
import type { SportsTeamMeta } from '../lib/types';

interface SubKey {
  league: 'NHL' | 'MLB';
  teamKey: string;
}

function subId(s: SubKey): string {
  return `${s.league}:${s.teamKey}`;
}

export function SportsSettings() {
  const navigate = useNavigate();
  const me = useStore((s) => s.me);
  const loadMe = useStore((s) => s.loadMe);

  const [nhl, setNhl] = useState<SportsTeamMeta[]>([]);
  const [mlb, setMlb] = useState<SportsTeamMeta[]>([]);
  const [subs, setSubs] = useState<Set<string>>(new Set());
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const loadSports = useStore((s) => s.loadSports);

  useEffect(() => {
    let cancelled = false;
    Promise.all([api.getSportsTeams(), api.getSportsSubs()])
      .then(([teams, mySubs]) => {
        if (cancelled) return;
        setNhl(teams.nhl);
        setMlb(teams.mlb);
        setSubs(new Set(mySubs.subs.map(subId)));
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Persist the team set whenever it changes (debounced via a flush
  // queue would be nicer, but a flat write per toggle is fine — the
  // server replaces the whole row set in one transaction).
  async function commit(next: Set<string>): Promise<void> {
    setSubs(next);
    setSaving(true);
    setSaveError(null);
    try {
      const payload: SubKey[] = [];
      for (const id of next) {
        const [league, ...rest] = id.split(':');
        if (league !== 'NHL' && league !== 'MLB') continue;
        payload.push({ league, teamKey: rest.join(':') });
      }
      // eslint-disable-next-line no-console
      console.log('[sports] PUT /me/sports/subs', { count: payload.length, payload });
      const res = await api.setSportsSubs(payload);
      // eslint-disable-next-line no-console
      console.log('[sports] PUT response', res);
      // Verify the server actually persisted what we sent. If the
      // count on the response is less than what we sent, the server
      // dropped rows (validation, allowlist, dedupe). Surface that
      // so we can see the mismatch instead of pretending it saved.
      if (res?.count !== payload.length) {
        setSaveError(
          `server saved ${res?.count ?? '?'} of ${payload.length} subs`,
        );
      }
      // Refresh the store-level subs so the /sports tab + live-game
      // badge update immediately.
      loadSports().catch(() => undefined);
      // Also re-fetch our local state so the pills match server
      // truth (in case the server filtered any row out). This makes
      // any silent server-side trim visible — pill bounces back.
      try {
        const { subs: serverSubs } = await api.getSportsSubs();
        // eslint-disable-next-line no-console
        console.log('[sports] GET after PUT — server subs', serverSubs);
        setSubs(new Set(serverSubs.map(subId)));
      } catch (gerr) {
        // eslint-disable-next-line no-console
        console.warn('[sports] verification GET failed', gerr);
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[sports] PUT failed', err);
      setSaveError(
        err instanceof Error ? err.message || 'failed' : 'failed',
      );
      try {
        const { subs: serverSubs } = await api.getSportsSubs();
        setSubs(new Set(serverSubs.map(subId)));
      } catch {
        /* if the GET also fails, leave the optimistic state up */
      }
    } finally {
      setSaving(false);
    }
  }

  async function toggleTeam(league: 'NHL' | 'MLB', teamKey: string): Promise<void> {
    const id = subId({ league, teamKey });
    const next = new Set(subs);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    await commit(next);
  }

  async function toggleNotify(
    key: 'sportsNotifications' | 'sportsNotifyStart' | 'sportsNotifyScore' | 'sportsNotifyFinal',
  ): Promise<void> {
    const next = !(me?.[key] ?? true);
    await api.updateMe({ [key]: next });
    await loadMe();
  }

  // Master kill switch defaults to true in the local fallback so the
  // page never reads as "everything off" while /me is in-flight.
  const master = me?.sportsNotifications ?? true;
  const startOn = me?.sportsNotifyStart ?? true;
  const scoreOn = me?.sportsNotifyScore ?? true;
  const finalOn = me?.sportsNotifyFinal ?? true;

  const nhlSorted = useMemo(() => nhl.slice(), [nhl]);
  const mlbSorted = useMemo(() => mlb.slice(), [mlb]);

  return (
    <Page>
      <Navbar
        title="Sports"
        left={
          <NavbarBackLink
            text="Profile"
            onClick={() => navigate(-1)}
          />
        }
      />

      {saveError ? (
        <Block
          inset
          className="!mt-2 text-center text-sm"
          style={{ color: 'var(--danger)' }}
        >
          Couldn't save changes: {saveError}. Try again in a moment.
        </Block>
      ) : null}

      <BlockTitle>Notifications</BlockTitle>
      <Block strong inset className="!py-0">
        <List nested>
          <ListItem
            title="Sports alerts"
            subtitle="Master switch for all sports pushes."
            after={
              <PillToggle
                on={master}
                onChange={() => toggleNotify('sportsNotifications')}
                onLabel="On"
                offLabel="Off"
              />
            }
          />
          <ListItem
            title="Game starting"
            subtitle="Push when a followed team's game goes live."
            after={
              <PillToggle
                on={startOn}
                disabled={!master}
                onChange={() => toggleNotify('sportsNotifyStart')}
                onLabel="On"
                offLabel="Off"
              />
            }
          />
          <ListItem
            title="Score changes"
            subtitle="Goals (NHL) and runs scored (MLB)."
            after={
              <PillToggle
                on={scoreOn}
                disabled={!master}
                onChange={() => toggleNotify('sportsNotifyScore')}
                onLabel="On"
                offLabel="Off"
              />
            }
          />
          <ListItem
            title="Final result"
            subtitle="Win / loss when the game ends."
            after={
              <PillToggle
                on={finalOn}
                disabled={!master}
                onChange={() => toggleNotify('sportsNotifyFinal')}
                onLabel="On"
                offLabel="Off"
              />
            }
          />
        </List>
      </Block>

      <BlockTitle>NHL teams</BlockTitle>
      <Block strong inset className="!py-0">
        {!loaded ? (
          <div className="py-6 text-center text-sm" style={{ color: 'var(--text-dim)' }}>
            Loading teams…
          </div>
        ) : nhlSorted.length === 0 ? (
          <div className="py-6 text-center text-sm" style={{ color: 'var(--text-dim)' }}>
            No teams available.
          </div>
        ) : (
          <List nested>
            {nhlSorted.map((t) => {
              const id = subId({ league: 'NHL', teamKey: t.key });
              const on = subs.has(id);
              return (
                <ListItem
                  key={id}
                  title={t.name}
                  media={
                    t.logo ? (
                      <img
                        src={t.logo}
                        alt=""
                        width={28}
                        height={28}
                        style={{ objectFit: 'contain' }}
                      />
                    ) : (
                      <span
                        style={{
                          display: 'inline-flex',
                          width: 28,
                          height: 28,
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: 999,
                          background: 'var(--bubble-them, #E5E5EA)',
                          fontSize: 11,
                          fontWeight: 700,
                        }}
                      >
                        {t.abbr}
                      </span>
                    )
                  }
                  after={
                    <PillToggle
                      on={on}
                      disabled={saving}
                      onChange={() => toggleTeam('NHL', t.key)}
                      onLabel="Following"
                      offLabel="Follow"
                    />
                  }
                />
              );
            })}
          </List>
        )}
      </Block>

      <BlockTitle>MLB teams</BlockTitle>
      <Block strong inset className="!py-0">
        {!loaded ? (
          <div className="py-6 text-center text-sm" style={{ color: 'var(--text-dim)' }}>
            Loading teams…
          </div>
        ) : mlbSorted.length === 0 ? (
          <div className="py-6 text-center text-sm" style={{ color: 'var(--text-dim)' }}>
            No teams available.
          </div>
        ) : (
          <List nested>
            {mlbSorted.map((t) => {
              const id = subId({ league: 'MLB', teamKey: t.key });
              const on = subs.has(id);
              return (
                <ListItem
                  key={id}
                  title={t.name}
                  media={
                    t.logo ? (
                      <img
                        src={t.logo}
                        alt=""
                        width={28}
                        height={28}
                        style={{ objectFit: 'contain' }}
                      />
                    ) : (
                      <span
                        style={{
                          display: 'inline-flex',
                          width: 28,
                          height: 28,
                          alignItems: 'center',
                          justifyContent: 'center',
                          borderRadius: 999,
                          background: 'var(--bubble-them, #E5E5EA)',
                          fontSize: 11,
                          fontWeight: 700,
                        }}
                      >
                        {t.abbr}
                      </span>
                    )
                  }
                  after={
                    <PillToggle
                      on={on}
                      disabled={saving}
                      onChange={() => toggleTeam('MLB', t.key)}
                      onLabel="Following"
                      offLabel="Follow"
                    />
                  }
                />
              );
            })}
          </List>
        )}
      </Block>

      <Block className="text-sm !mt-2 !mb-6" style={{ color: 'var(--text-dim)' }}>
        Notifications fire only for teams you follow. Turn off the master
        switch above to silence sports pushes entirely.
      </Block>
    </Page>
  );
}
