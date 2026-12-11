import { useCallback, useEffect, useState } from 'react';
import { api, type ClaimJson, type GroundDetail, type GridRow } from './api';
import { GUIDE_FIELDS, FIELD_DEFS, PUB_STANCES, SOURCE_KINDS, type GuideField } from '../server/fields';
import { valuesAgree } from '../server/reconcile';

function ClaimCard({
  claim,
  field,
  onDecide,
}: {
  claim: ClaimJson;
  field?: GuideField;
  onDecide: (id: number, action: 'approved' | 'rejected', value?: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(claim.value);
  const def = field ? FIELD_DEFS[field] : null;
  const display = claim.decided_value ?? claim.value;
  const isPub = claim.pub_name !== undefined && claim.pub_name !== null;
  const pubPayload = isPub ? safeParse(display) : null;
  const attrPayload = pubPayload?.kind ? pubPayload : null;
  const shoutPayload = pubPayload?.line && pubPayload?.audience ? pubPayload : null;

  return (
    <div className={`candidate-card ${claim.status}`}>
      {attrPayload ? (
        <div>
          <strong>{attrPayload.name}</strong>{' '}
          <span className="chip candidate">{attrPayload.kind}</span>{' '}
          <span className="chip">{fmtDist(attrPayload.distance_m)}</span>
          {attrPayload.rivalry && (
            <div>
              <span className={`chip ${attrPayload.rivalry.intensity === 'fierce' ? 'conflict' : 'candidate'}`}>
                {attrPayload.rivalry.intensity}
              </span>{' '}
              {attrPayload.rivalry.home_team} vs {attrPayload.rivalry.rival_team}
              {attrPayload.rivalry.derby ? ` (${attrPayload.rivalry.derby})` : ''}
            </div>
          )}
          <div className="muted">{attrPayload.blurb}</div>
        </div>
      ) : shoutPayload ? (
        <div>
          <span className="chip">{shoutPayload.audience}</span> “{shoutPayload.line}”
        </div>
      ) : pubPayload ? (
        <div>
          <strong>{pubPayload.name}</strong> <span className="chip candidate">{pubPayload.stance}</span>
          <div className="muted">
            {[pubPayload.address, pubPayload.note, pubPayload.walk_minutes != null ? `${pubPayload.walk_minutes} min walk` : null]
              .filter(Boolean)
              .join(' | ')}
          </div>
        </div>
      ) : (
        <div style={{ fontWeight: 600 }}>{display}</div>
      )}
      {claim.quote && <blockquote>{claim.quote}</blockquote>}
      <div className="meta">
        <span>{claim.status}</span>
        <span>
          {claim.source_kind} (tier {claim.source_tier})
        </span>
        <a href={claim.source_url} target="_blank" rel="noreferrer">
          source
        </a>
        {claim.model_confidence !== null && <span>confidence {claim.model_confidence}</span>}
        {claim.quote_verified !== null && <span>quote {claim.quote_verified ? 'verified' : 'unverified'}</span>}
        {claim.decided_by && (
          <span>
            {claim.status} by {claim.decided_by} {claim.decided_at?.slice(0, 10)}
          </span>
        )}
      </div>
      {claim.status === 'pending' && (
        <div className="actions">
          <button onClick={() => onDecide(claim.id, 'approved')}>Approve</button>
          {!isPub && <button onClick={() => setEditing((e) => !e)}>Edit then approve</button>}
          <button onClick={() => onDecide(claim.id, 'rejected')}>Reject</button>
        </div>
      )}
      {editing && (
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            onDecide(claim.id, 'approved', editValue);
            setEditing(false);
          }}
        >
          <input
            style={{ minWidth: 280 }}
            value={editValue}
            onChange={(e) => setEditValue(e.target.value)}
            placeholder={def?.enumValues ? `one of: ${def.enumValues.join(', ')}` : 'value'}
          />
          <button className="primary" type="submit">
            Approve edited value
          </button>
        </form>
      )}
    </div>
  );
}

/** Pending claims that say the same thing in different words → one card. */
function clusterClaims(claims: ClaimJson[]): ClaimJson[][] {
  const clusters: ClaimJson[][] = [];
  for (const c of claims) {
    const cl = clusters.find((g) => valuesAgree(g[0]!.value, c.value));
    if (cl) cl.push(c);
    else clusters.push([c]);
  }
  return clusters;
}

function ClaimGroup({
  claims,
  field,
  onDecide,
}: {
  claims: ClaimJson[];
  field?: GuideField;
  onDecide: (id: number, action: 'approved' | 'rejected', value?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [merged, setMerged] = useState<string | null>(null);
  const [mergeMsg, setMergeMsg] = useState('');
  const [busy, setBusy] = useState(false);
  if (claims.length === 1) return <ClaimCard claim={claims[0]!} field={field} onDecide={onDecide} />;
  const rep = claims.reduce((a, b) => ((b.model_confidence ?? 0) > (a.model_confidence ?? 0) ? b : a));
  const pending = claims.filter((c) => c.status === 'pending');
  const decideAll = (action: 'approved' | 'rejected') => {
    for (const c of pending) onDecide(c.id, action);
  };
  const suggestMerge = async () => {
    setBusy(true);
    setMergeMsg('');
    try {
      const r = await api<{ merged: string }>('/claims/merge', {
        method: 'POST',
        body: JSON.stringify({ ids: claims.map((c) => c.id) }),
      });
      if (!r.merged) setMergeMsg('The model could not merge these. Edit a candidate by hand instead.');
      setMerged(r.merged || '');
    } catch (e) {
      setMergeMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const approveMerged = () => {
    if (!rep) return;
    // The rep claim carries the merged text; the rest approve as sources.
    onDecide(rep.id, 'approved', merged ?? undefined);
    for (const c of pending) if (c.id !== rep.id) onDecide(c.id, 'approved');
    setMerged(null);
  };
  return (
    <div className={`candidate-card ${rep.status}`}>
      <div style={{ fontWeight: 600 }}>
        {rep.decided_value ?? rep.value}{' '}
        <span className="chip candidate">{claims.length} candidates, same fact</span>
      </div>
      {rep.quote && <blockquote>{rep.quote}</blockquote>}
      <div className="meta">
        <span>{rep.status}</span>
        <span>
          {claims.length} sources: {[...new Set(claims.map((c) => `${c.source_kind} (t${c.source_tier})`))].join(', ')}
        </span>
        <button className="link" onClick={() => setOpen((o) => !o)}>
          {open ? 'hide' : 'show'} all
        </button>
      </div>
      {open &&
        claims.map((c) => (
          <div key={c.id} className="meta" style={{ marginTop: 4 }}>
            <span>{c.value}</span>
            <a href={c.source_url} target="_blank" rel="noreferrer">
              {c.source_kind}
            </a>
            <span>{c.status}</span>
          </div>
        ))}
      {pending.length > 0 && (
        <div className="actions">
          <button onClick={() => decideAll('approved')}>Approve all {pending.length}</button>
          <button disabled={busy} onClick={suggestMerge}>
            {busy ? 'Merging...' : 'Suggest merged value'}
          </button>
          <button onClick={() => decideAll('rejected')}>Reject all</button>
        </div>
      )}
      {mergeMsg && <div className="error">{mergeMsg}</div>}
      {merged !== null && (
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            approveMerged();
          }}
        >
          <input style={{ minWidth: 320 }} value={merged} onChange={(e) => setMerged(e.target.value)} />
          <button className="primary" type="submit">
            Approve merged value
          </button>
          <button type="button" onClick={() => setMerged(null)}>
            Discard
          </button>
        </form>
      )}
    </div>
  );
}

function safeParse(s: string): Record<string, any> | null {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function fmtDist(m?: number): string {
  if (m == null) return '';
  return m < 1609 ? `${m} m` : `${(m / 1609).toFixed(1)} mi`;
}

function AddFact({ groundId, onAdded }: { groundId: string; onAdded: () => void }) {
  const [subject, setSubject] = useState<'field' | 'pub'>('field');
  const [field, setField] = useState<GuideField>('away_section');
  const [value, setValue] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [err, setErr] = useState('');
  const [pub, setPub] = useState({ name: '', stance: 'away', address: '', lat: '', lng: '', walk_minutes: '', note: '', osm_id: '' });
  const def = FIELD_DEFS[field];

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr('');
    try {
      if (subject === 'field') {
        await api('/claims', {
          method: 'POST',
          body: JSON.stringify({ ground_id: groundId, subject: 'field', field, value, source_url: sourceUrl || undefined }),
        });
        setValue('');
      } else {
        await api('/claims', {
          method: 'POST',
          body: JSON.stringify({
            ground_id: groundId,
            subject: 'pub',
            pub: { ...pub, lat: pub.lat || undefined, lng: pub.lng || undefined, walk_minutes: pub.walk_minutes || undefined },
            source_url: sourceUrl || undefined,
          }),
        });
        setPub({ name: '', stance: 'away', address: '', lat: '', lng: '', walk_minutes: '', note: '', osm_id: '' });
      }
      onAdded();
    } catch (e2) {
      setErr((e2 as Error).message);
    }
  };

  return (
    <form className="inline" onSubmit={submit}>
      <select value={subject} onChange={(e) => setSubject(e.target.value as 'field' | 'pub')}>
        <option value="field">Field fact</option>
        <option value="pub">Pub</option>
      </select>
      {subject === 'field' ? (
        <>
          <select value={field} onChange={(e) => setField(e.target.value as GuideField)}>
            {GUIDE_FIELDS.map((f) => (
              <option key={f} value={f}>
                {FIELD_DEFS[f].label}
              </option>
            ))}
          </select>
          <input
            style={{ minWidth: 280 }}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={def.enumValues ? `one of: ${def.enumValues.join(', ')}` : 'value'}
            required
          />
        </>
      ) : (
        <>
          <input placeholder="Pub name" required value={pub.name} onChange={(e) => setPub({ ...pub, name: e.target.value })} />
          <select value={pub.stance} onChange={(e) => setPub({ ...pub, stance: e.target.value })}>
            {PUB_STANCES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <input placeholder="Note" style={{ width: 200 }} value={pub.note} onChange={(e) => setPub({ ...pub, note: e.target.value })} />
          <input placeholder="Address" value={pub.address} onChange={(e) => setPub({ ...pub, address: e.target.value })} />
          <input placeholder="lat" style={{ width: 80 }} value={pub.lat} onChange={(e) => setPub({ ...pub, lat: e.target.value })} />
          <input placeholder="lng" style={{ width: 80 }} value={pub.lng} onChange={(e) => setPub({ ...pub, lng: e.target.value })} />
          <input placeholder="walk min" style={{ width: 70 }} value={pub.walk_minutes} onChange={(e) => setPub({ ...pub, walk_minutes: e.target.value })} />
          <input placeholder="osm id" style={{ width: 120 }} value={pub.osm_id} onChange={(e) => setPub({ ...pub, osm_id: e.target.value })} />
        </>
      )}
      <input placeholder="Source URL (optional)" style={{ width: 200 }} value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} />
      <button type="submit">Add candidate</button>
      {err && <span className="error">{err}</span>}
    </form>
  );
}

function AddUrl({ groundId, onAdded }: { groundId: string; onAdded: () => void }) {
  const [url, setUrl] = useState('');
  const [msg, setMsg] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const r = await api<{ id: number | null; note?: string }>(`/grounds/${groundId}/documents`, {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      setMsg(r.note ?? 'Added to the fetch queue (runs on the next fetch step).');
      setUrl('');
      onAdded();
    } catch (e2) {
      setMsg((e2 as Error).message);
    }
  };
  return (
    <form className="inline" onSubmit={submit}>
      <input placeholder="Paste a source URL to fetch" style={{ width: 280 }} value={url} onChange={(e) => setUrl(e.target.value)} required />
      <button type="submit">Add URL</button>
      {msg && <span className="muted">{msg}</span>}
    </form>
  );
}

type SectionKey = GuideField | '__pubs' | '__attractions' | '__sources' | '__add';

const SECTION_KEYS: SectionKey[] = [...GUIDE_FIELDS, '__pubs', '__attractions', '__sources', '__add'];

export default function GroundReview({
  id,
  onBack,
  onNav,
}: {
  id: string;
  onBack: () => void;
  onNav: (id: string) => void;
}) {
  const [detail, setDetail] = useState<GroundDetail | null>(null);
  const [allIds, setAllIds] = useState<string[]>([]);
  const [selected, setSelected] = useState<SectionKey | null>(null);
  const [msg, setMsg] = useState('');

  const reload = useCallback(() => {
    api<GroundDetail>(`/grounds/${id}`).then(setDetail);
  }, [id]);
  useEffect(() => {
    setSelected(null);
    reload();
  }, [reload]);
  useEffect(() => {
    api<GridRow[]>('/grounds').then((rows) => setAllIds(rows.map((r) => r.wikidata_venue)));
  }, []);

  const decide = async (claimId: number, action: 'approved' | 'rejected', value?: string) => {
    await api(`/claims/${claimId}/decision`, { method: 'POST', body: JSON.stringify({ action, value }) });
    reload();
  };

  const approveAll = async () => {
    const r = await api<{ approved: number }>(`/grounds/${id}/approve-all`, { method: 'POST', body: '{}' });
    setMsg(`Approved ${r.approved} pending candidates.`);
    reload();
  };

  const exportGround = async () => {
    const r = await api<{ written: string[]; skipped: { ground: string; reason: string }[]; errors: string[] }>('/export', {
      method: 'POST',
      body: JSON.stringify({ ground: id }),
    });
    setMsg(
      r.written.length
        ? `Wrote data/grounds/${id}.json`
        : `Nothing written. ${[...r.skipped.map((s) => s.reason), ...r.errors].join('; ')}`,
    );
  };

  const idx = allIds.indexOf(id);
  const nav = useCallback(
    (d: number) => {
      const next = allIds[(idx + d + allIds.length) % allIds.length];
      if (next) onNav(next);
    },
    [allIds, idx, onNav],
  );

  const pendingFor = (d: GroundDetail, key: SectionKey): ClaimJson[] => {
    if (key === '__pubs') return d.pubs.flatMap((p) => p.claims).filter((c) => c.status === 'pending');
    if (key === '__attractions')
      return d.attractions.flatMap((a) => a.claims).filter((c) => c.status === 'pending');
    if (key === '__sources' || key === '__add') return [];
    return d.fields[key]?.candidates.filter((c) => c.status === 'pending') ?? [];
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'TEXTAREA') return;
      if (e.key === 'n') nav(1);
      if (e.key === 'p') nav(-1);
      if ((e.key === 'j' || e.key === 'k') && detail) {
        const i = SECTION_KEYS.indexOf(active);
        setSelected(SECTION_KEYS[(i + (e.key === 'j' ? 1 : -1) + SECTION_KEYS.length) % SECTION_KEYS.length]!);
      }
      if ((e.key === 'a' || e.key === 'r') && detail) {
        const cand = pendingFor(detail, active).find((c) => c.status === 'pending');
        if (cand) decide(cand.id, e.key === 'a' ? 'approved' : 'rejected');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  if (!detail) return <p>Loading...</p>;
  const g = detail.ground;

  const sections: { key: SectionKey; label: string; state?: string; pending: number }[] = [
    ...GUIDE_FIELDS.map((f) => ({
      key: f as SectionKey,
      label: FIELD_DEFS[f].label,
      state: detail.fields[f]!.state,
      pending: clusterClaims(pendingFor(detail, f)).length,
    })),
    { key: '__pubs', label: 'Pubs', pending: pendingFor(detail, '__pubs').length },
    { key: '__attractions', label: 'Attractions', pending: pendingFor(detail, '__attractions').length },
    { key: '__sources', label: `Sources (${detail.documents.length})`, pending: 0 },
    { key: '__add', label: 'Add fact', pending: 0 },
  ];
  const firstPending = sections.find((s) => s.pending > 0)?.key;
  const active = selected ?? firstPending ?? 'away_section';

  return (
    <div>
      <div className="ground-head">
        <button onClick={onBack}>Back to grid</button>
        <button onClick={() => nav(-1)}>&larr; Prev</button>
        <button onClick={() => nav(1)}>Next &rarr;</button>
        <h2>{g.venue_name}</h2>
        <span className="muted">
          {g.city} | {g.teams.join(', ')} | {g.competitions.join(', ')}
        </span>
        <button onClick={approveAll}>Approve all pending</button>
        <button className="primary" onClick={exportGround}>
          Export this ground
        </button>
        {msg && <span className="muted">{msg}</span>}
      </div>
      <p className="muted">
        Keys: <span className="kbd">n</span>/<span className="kbd">p</span> next/prev ground, <span className="kbd">j</span>/
        <span className="kbd">k</span> next/prev section, <span className="kbd">a</span> approve /{' '}
        <span className="kbd">r</span> reject the first pending candidate in the open section.
      </p>

      <div className="review-layout">
        <nav className="review-nav">
          {sections.map((s) => (
            <button
              key={s.key}
              className={`nav-item ${active === s.key ? 'active' : ''}`}
              onClick={() => setSelected(s.key)}
            >
              <span className="nav-label">{s.label}</span>
              {s.state && <span className={`chip ${s.state}`}>{s.state}</span>}
              {s.pending > 0 && <span className="pending-count">{s.pending}</span>}
            </button>
          ))}
        </nav>
        <div>
          {GUIDE_FIELDS.includes(active as GuideField) &&
            (() => {
              const f = active as GuideField;
              const fd = detail.fields[f]!;
              return (
                <div className="panel">
                  <h3>
                    {FIELD_DEFS[f].label} <span className={`chip ${fd.state}`}>{fd.state}</span>
                    {pendingFor(detail, f).length > 0 && (
                      <span className="muted">{clusterClaims(pendingFor(detail, f)).length} pending</span>
                    )}
                  </h3>
                  {fd.approvedValue && (
                    <div className="approved-value">
                      {fd.approvedValue}
                      <span className="muted">
                        {' '}
                        checked {fd.checked_on} by {fd.approved_by}
                      </span>
                    </div>
                  )}
                  {clusterClaims(fd.candidates).map((group) => (
                    <ClaimGroup key={group[0]!.id} claims={group} field={f} onDecide={decide} />
                  ))}
                  {fd.candidates.length === 0 && <span className="muted">No candidates yet.</span>}
                </div>
              );
            })()}
          {active === '__pubs' && (
            <div className="panel">
              <h3>Pubs</h3>
              {detail.pubs.length === 0 && <span className="muted">No pub candidates yet.</span>}
              {detail.pubs.map((p) => (
                <div key={p.name} style={{ marginBottom: 10 }}>
                  {p.claims.map((c) => (
                    <ClaimCard key={c.id} claim={c} onDecide={decide} />
                  ))}
                </div>
              ))}
            </div>
          )}
          {active === '__attractions' && (
            <div className="panel">
              <h3>
                Attractions{' '}
                <button onClick={() => api(`/grounds/${id}/attractions`, { method: 'POST' }).then(reload)}>
                  Find attractions
                </button>
              </h3>
              {detail.attractions.length === 0 && <span className="muted">No attraction candidates yet.</span>}
              {detail.attractions.map((a) => (
                <div key={a.name} style={{ marginBottom: 10 }}>
                  {a.claims.map((c) => (
                    <ClaimCard key={c.id} claim={c} onDecide={decide} />
                  ))}
                  {a.shoutouts.length > 0 && (
                    <div style={{ marginLeft: 16 }}>
                      <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>Shoutouts</div>
                      {a.shoutouts.map((s) => (
                        <ClaimCard key={s.id} claim={s} onDecide={decide} />
                      ))}
                    </div>
                  )}
                  {a.claims.some(
                    (c) => c.status === 'approved' && safeParse(c.decided_value ?? c.value)?.rivalry,
                  ) && (
                    <button
                      style={{ marginLeft: 16 }}
                      onClick={() => {
                        const approved = a.claims.find((c) => c.status === 'approved');
                        if (!approved) return;
                        api(`/grounds/${id}/claims/${approved.id}/more-shoutouts`, { method: 'POST' }).then(reload);
                      }}
                    >
                      3 more shoutout options
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {active === '__sources' && (
            <div className="panel">
              <h3>Sources ({detail.documents.length})</h3>
              {detail.documents.map((d) => (
                <div key={d.id} className="muted" style={{ marginBottom: 4 }}>
                  <span className={`cell ${d.status === 'fetched' ? 'approved' : d.status === 'failed' || d.status === 'blocked' ? 'conflict' : 'missing'}`}>
                    {d.status}
                  </span>{' '}
                  <a href={d.url} target="_blank" rel="noreferrer">
                    {d.url.slice(0, 80)}
                  </a>
                  {d.error && <span className="error"> {d.error}</span>}
                  {d.source_query && <span title={d.source_query}> ?</span>}
                </div>
              ))}
              <AddUrl groundId={id} onAdded={reload} />
            </div>
          )}
          {active === '__add' && (
            <div className="panel">
              <h3>Add a fact by hand</h3>
              <AddFact groundId={id} onAdded={reload} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
