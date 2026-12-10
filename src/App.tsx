import { useEffect, useState } from 'react';
import { api } from './api';
import CoverageGrid from './CoverageGrid';
import GroundReview from './GroundReview';
import Runs from './Runs';

type View = { name: 'grid' } | { name: 'ground'; id: string } | { name: 'runs' };

export default function App() {
  const [view, setView] = useState<View>({ name: 'grid' });
  const [reviewer, setReviewer] = useState('');

  useEffect(() => {
    api<{ value: string | null }>('/settings/reviewer').then((r) => setReviewer(r.value ?? 'reviewer'));
  }, []);

  return (
    <>
      <header>
        <h1>stadium-crawl</h1>
        <nav className="row">
          <button className={view.name === 'grid' ? 'active' : ''} onClick={() => setView({ name: 'grid' })}>
            Coverage
          </button>
          <button className={view.name === 'runs' ? 'active' : ''} onClick={() => setView({ name: 'runs' })}>
            Runs
          </button>
        </nav>
        <div className="spacer" />
        <label className="muted">
          Reviewer{' '}
          <input
            style={{ width: 120 }}
            value={reviewer}
            onChange={(e) => setReviewer(e.target.value)}
            onBlur={() => api(`/settings/reviewer`, { method: 'PUT', body: JSON.stringify({ value: reviewer }) })}
          />
        </label>
      </header>
      <main>
        {view.name === 'grid' && <CoverageGrid onOpen={(id) => setView({ name: 'ground', id })} />}
        {view.name === 'ground' && (
          <GroundReview id={view.id} onBack={() => setView({ name: 'grid' })} onNav={(id) => setView({ name: 'ground', id })} />
        )}
        {view.name === 'runs' && <Runs />}
      </main>
    </>
  );
}
