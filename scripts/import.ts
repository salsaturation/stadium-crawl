import { openDb } from '../server/db';
import { loadTargets, importCsvFacts } from '../server/csv';

const db = openDb();
const grounds = loadTargets(db);
const report = importCsvFacts(db);
console.log(`grounds: ${grounds}`);
console.log(`manual guide claims imported: ${report.guideClaims}`);
console.log(`manual pub claims imported: ${report.pubClaims}`);
if (report.skipped.length) {
  console.log(`skipped ${report.skipped.length}:`);
  for (const s of report.skipped.slice(0, 20)) console.log(`  ${s.row}: ${s.reason}`);
}
