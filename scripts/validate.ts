// Fails the build when any file in data/grounds does not match the schema.
import { validateGroundDir } from '../server/export';

const results = validateGroundDir();
if (results.length === 0) {
  console.log('all files in data/grounds validate against the schema');
  process.exit(0);
}
for (const r of results) {
  console.error(`${r.file}:`);
  for (const e of r.errors) console.error(`  ${e}`);
}
process.exit(1);
