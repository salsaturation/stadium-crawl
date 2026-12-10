import { useEffect, useState } from 'react';
import { api, type RunRow } from './api';

export default function Runs() {
  const [runs, setRuns] = useState<RunRow[]>([]);
  useEffect(() => {
    const load = () => api<RunRow[]>('/runs').then(setRuns);
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, []);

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
            <th>Counts</th>
            <th>Cost ($)</th>
            <th>Errors</th>
            <th>Started</th>
            <th>Finished</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td>{r.id}</td>
              <td>{r.step}</td>
              <td className="muted" style={{ maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {r.scope}
              </td>
              <td>{r.status}</td>
              <td className="muted">{r.counts}</td>
              <td>{r.cost_usd.toFixed(2)}</td>
              <td className="muted">{r.errors}</td>
              <td>{r.created_at.slice(0, 19).replace('T', ' ')}</td>
              <td>{r.finished_at?.slice(0, 19).replace('T', ' ') ?? ''}</td>
            </tr>
          ))}
          {runs.length === 0 && (
            <tr>
              <td colSpan={9} className="muted">
                No runs yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
