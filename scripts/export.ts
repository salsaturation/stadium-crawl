import { openDb } from '../server/db';
import { exportGrounds } from '../server/export';

const ground = process.argv[2];
const db = openDb();
const report = exportGrounds(db, undefined, { ground });
console.log(`written: ${report.written.length}`);
for (const id of report.written) console.log(`  data/grounds/${id}.json`);
for (const s of report.skipped) console.log(`skipped ${s.ground}: ${s.reason}`);
for (const e of report.errors) console.log(`error: ${e}`);
