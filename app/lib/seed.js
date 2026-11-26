import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { get, run } from './db.js';

const seedFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/catalog.json');

/** Seed the catalog once, on first start, if it is empty. */
export function ensureSeeded() {
  const n = get('SELECT COUNT(*) AS n FROM catalog').n;
  if (n > 0) return 0;
  let count = 0;
  try {
    const rows = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
    const stmt = `INSERT INTO catalog (brand, material, color_name, color_hex, model, barcode, url) VALUES (?, ?, ?, ?, '', '', '')`;
    for (const r of rows) {
      run(stmt, r.brand, r.material, r.color_name, r.color_hex || '#888888');
      count++;
    }
  } catch (e) {
    console.error('catalog seed failed:', e.message);
  }
  if (count) console.log(`seeded catalog with ${count} entries`);
  return count;
}
