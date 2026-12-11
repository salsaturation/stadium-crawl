import { useEffect, useMemo, useState } from 'react';
import { api, type GridRow } from './api';
import { GUIDE_FIELDS, FIELD_DEFS, CELL_STATES, type CellState } from '../server/fields';

interface Summary {
  grounds: number;
  leagues: { league: string; grounds: number; pct: number }[];
  fields: { field: string; pct: number }[];
}

const LEAGUE_LABELS: Record<string, string> = {
  premier_league: 'Premier League',
  championship: 'Championship',
  league_one: 'League One',
  league_two: 'League Two',
  scottish_premiership: 'Scottish Premiership',
  bundesliga: 'Bundesliga',
  la_liga: 'La Liga',
  serie_a: 'Serie A',
  ligue_1: 'Ligue 1',
  eredivisie: 'Eredivisie',
  primeira_liga: 'Primeira Liga',
  champions_league: 'Champions League',
};

export default function CoverageGrid({ onOpen }: { onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<GridRow[]>([]);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [league, setLeague] = useState('');
  const [team, setTeam] = useState('');
  const [status, setStatus] = useState('');
  const [selGrounds, setSelGrounds] = useState<Set<string>>(new Set());
  const [selFields, setSelFields] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState('');

  const reload = () => {
    api<GridRow[]>('/grounds').then(setRows);
    api<Summary>('/summary').then(setSummary);
  };
  useEffect(reload, []);

  const leagues = useMemo(() => {
    const s = new Set<string>();
    rows.forEach((r) => r.competitions.forEach((c) => s.add(c)));
    return [...s].sort();
  }, [rows]);

  const filtered = useMemo(() => {
    const t = team.trim().toLowerCase();
    return rows.filter((r) => {
      if (league && !r.competitions.includes(league)) return false;
      if (
        t &&
        !r.teams.some((x) => x.toLowerCase().includes(t)) &&
        !r.venue_name.toLowerCase().includes(t) &&
        !(r.city ?? '').toLowerCase().includes(t)
      )
        return false;
      if (status) {
        const hit =
          GUIDE_FIELDS.some((f) => r.cells[f]!.state === status) ||
          r.pubs.state === status ||
          r.attractions.state === status;
        if (!hit) return false;
      }
      return true;
    });
  }, [rows, league, team, status]);

  const grouped = useMemo(() => {
    const map = new Map<string, GridRow[]>();
    for (const r of filtered) {
      const key = league || (r.competitions[0] ?? 'other');
      map.set(key, [...(map.get(key) ?? []), r]);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [filtered, league]);

  const toggle = (set: Set<string>, v: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    apply(next);
  };

  const research = async () => {
    if (selGrounds.size === 0 && selFields.size === 0) {
      setMsg('Select rows or columns first.');
      return;
    }
    const grounds = selGrounds.size ? [...selGrounds] : filtered.map((r) => r.wikidata_venue);
    const fields = selFields.size ? [...selFields] : [...GUIDE_FIELDS];
    await api('/runs', { method: 'POST', body: JSON.stringify({ grounds, fields }) });
    setMsg(`Queued a research run for ${grounds.length} grounds x ${fields.length} fields.`);
    setSelGrounds(new Set());
    setSelFields(new Set());
  };

  const cellTitle = (c: { state: CellState; pending: number; approvedValue?: string | null }) =>
    `${c.state}${c.pending ? ` (${c.pending} pending)` : ''}${c.approvedValue ? `: ${c.approvedValue}` : ''}`;

  return (
    <div>
      {summary && (
        <>
          <div className="summary">
            {summary.leagues.map((l) => (
              <div className="bar" key={l.league}>
                <div className="label">
                  <span>{LEAGUE_LABELS[l.league] ?? l.league}</span>
                  <span>{l.pct}%</span>
                </div>
                <div className="track">
                  <div className="fill" style={{ width: `${l.pct}%` }} />
                </div>
              </div>
            ))}
          </div>
          <div className="summary">
            {summary.fields.map((f) => (
              <div className="bar" key={f.field} style={{ minWidth: 110 }}>
                <div className="label">
                  <span>{FIELD_DEFS[f.field as keyof typeof FIELD_DEFS]?.label ?? f.field}</span>
                  <span>{f.pct}%</span>
                </div>
                <div className="track">
                  <div className="fill" style={{ width: `${f.pct}%` }} />
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="filters">
        <select value={league} onChange={(e) => setLeague(e.target.value)}>
          <option value="">All leagues</option>
          {leagues.map((l) => (
            <option key={l} value={l}>
              {LEAGUE_LABELS[l] ?? l}
            </option>
          ))}
        </select>
        <input placeholder="Team, ground or city" value={team} onChange={(e) => setTeam(e.target.value)} />
        <select value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Any status</option>
          {CELL_STATES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <button className="primary" onClick={research}>
          Research
        </button>
        <button onClick={() => api('/import', { method: 'POST' }).then(reload)}>Import CSV sheets</button>
        <button onClick={() => api('/export', { method: 'POST', body: '{}' }).then((r) => { setMsg(`Exported ${(r as { written: string[] }).written.length} ground files.`); })}>
          Export JSON
        </button>
        <span className="muted">{filtered.length} grounds</span>
        {msg && <span className="muted">{msg}</span>}
      </div>

      <table className="grid">
        <thead>
          <tr>
            <th />
            <th>Ground</th>
            <th>Teams</th>
            {GUIDE_FIELDS.map((f) => (
              <th key={f}>
                <div className="colhead">
                  <span>{FIELD_DEFS[f].label}</span>
                  <input
                    type="checkbox"
                    title={`Select column ${f}`}
                    checked={selFields.has(f)}
                    onChange={() => toggle(selFields, f, setSelFields)}
                  />
                </div>
              </th>
            ))}
            <th>Pubs</th>
            <th title="Nearby attractions and rival shoutouts">Attractions</th>
          </tr>
        </thead>
        <tbody>
          {grouped.map(([lg, rs]) => (
            <>
              <tr className="league" key={`lg-${lg}`}>
                <td colSpan={3 + GUIDE_FIELDS.length + 2}>{LEAGUE_LABELS[lg] ?? lg}</td>
              </tr>
              {rs.map((r) => (
                <tr key={r.wikidata_venue} onClick={() => onOpen(r.wikidata_venue)} style={{ cursor: 'pointer' }}>
                  <td onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={selGrounds.has(r.wikidata_venue)}
                      onChange={() => toggle(selGrounds, r.wikidata_venue, setSelGrounds)}
                    />
                  </td>
                  <td className="venue">{r.venue_name}</td>
                  <td className="muted">{r.teams.join(', ')}</td>
                  {GUIDE_FIELDS.map((f) => {
                    const c = r.cells[f]!;
                    return (
                      <td key={f}>
                        <span className={`cell ${c.state}`} title={cellTitle(c)}>
                          {c.state === 'approved' ? 'ok' : c.pending || ''}
                        </span>
                      </td>
                    );
                  })}
                  <td>
                    <span className={`cell ${r.pubs.state}`} title={`${r.pubs.approved} approved, ${r.pubs.pending} pending`}>
                      {r.pubs.approved + r.pubs.pending || ''}
                    </span>
                  </td>
                  <td>
                    <span
                      className={`cell ${r.attractions.state}`}
                      title={`${r.attractions.approved} approved, ${r.attractions.pending} pending`}
                    >
                      {r.attractions.approved + r.attractions.pending || ''}
                    </span>
                  </td>
                </tr>
              ))}
            </>
          ))}
        </tbody>
      </table>
    </div>
  );
}
