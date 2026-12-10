import { useEffect, useState } from 'react';
import { api, type RunRow } from './api';

function Counts({ raw }: { raw: string }) {
  try {
    const c = JSON.parse(raw) as Record<string, number>;
    const parts = Object.entries(c)
      .filter(([, v]) => v !== 0)
      .map(([k, v]) => `${k} ${v}`);
    return <span className="muted">{parts.join(', ') || '-'}</span>;
  } catch {
    return <span className="muted">{raw}</span>;
  }
}

export default function Runs() {
  const [runs, setRuns] = useState<RunRow[]>([]);
  const load = () => api<RunRow[]>('/runs').then(setRuns);
  useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, []);

  const act = async (id: number, action: 'pause' | 'resume') => {
    await api(`/runs/${id}/${action}`, { method: 'POST' });
    load();
  };

  return (
    <div>
      <h2>Runs</h2>
      <table className="runs">
        <thead>
          <tr>
            <th>#</th>
            <th>Step</th>
            <th>Scope</th>
            <th>Status</th>
            <th>Progress</th>
            <th>Cost ($)</th>
            <th>Errors</th>
            <th>Started</th>
            <th>Finished</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => {
            const errors = JSON.parse(r.errors) as string[];
            return (
              <tr key={r.id}>
                <td>{r.id}</td>
                <td>{r.step}</td>
                <td className="muted" style={{ maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }} title={r.scope}>
                  {r.scope}
                </td>
                <td>{r.status}</td>
                <td>
                  <Counts raw={r.counts} />
                </td>
                <td>{r.cost_usd.toFixed(3)}</td>
                <td className="error" title={errors.join('\n')}>
                  {errors.length ? `${errors.length} error${errors.length > 1 ? 's' : ''}` : ''}
                </td>
                <td>{r.created_at.slice(0, 19).replace('T', ' ')}</td>
                <td>{r.finished_at?.slice(0, 19).replace('T', ' ') ?? ''}</td>
                <td>
                  {(r.status === 'running' || r.status === 'queued') && (
                    <button onClick={() => act(r.id, 'pause')}>Pause</button>
                  )}
                  {(r.status === 'paused' || r.status === 'failed') && (
                    <button onClick={() => act(r.id, 'resume')}>Resume</button>
                  )}
                </td>
              </tr>
            );
          })}
          {runs.length === 0 && (
            <tr>
              <td colSpan={10} className="muted">
                No runs yet. Select rows or columns on the coverage grid and press Research.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
