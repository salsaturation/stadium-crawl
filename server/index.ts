import './env'; // loads .env; must stay first so module-scope env reads see it
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from './db';
import { createApi } from './api';
import { loadTargets } from './csv';
import { resumePending } from './runner';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT ?? 5173);

async function main() {
  const db = openDb();
  // First run convenience: seed the targets table from the CSV if empty.
  const count = (db.prepare('SELECT COUNT(*) AS n FROM grounds').get() as { n: number }).n;
  if (count === 0) {
    const n = loadTargets(db);
    console.log(`loaded ${n} target grounds`);
  }
  resumePending(db);

  const app = express();
  app.use(express.json());
  app.use('/api', createApi(db));

  if (process.env.NODE_ENV === 'production') {
    const dist = path.join(ROOT, 'dist');
    app.use(express.static(dist));
    app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
  } else {
    const { createServer } = await import('vite');
    const vite = await createServer({
      
      server: { middlewareMode: true, watch: { usePolling: true, interval: 1000 } },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    app.use('*', async (req, res, next) => {
      try {
        const template = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
        res.status(200).set({ 'Content-Type': 'text/html' }).end(await vite.transformIndexHtml(req.originalUrl, template));
      } catch (e) {
        next(e);
      }
    });
  }

  app.listen(PORT, () => {
    console.log(`stadium-crawl UI: http://localhost:${PORT}`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
