// Generates seed/catalog.json with common Bambu Lab and Polyterra filaments.
// Run: node tools/seed-gen.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COLORS = [
  ['Black', '#1a1a1a'],
  ['White', '#f5f5f0'],
  ['Natural', '#e8d8b0'],
  ['Gray', '#8a8a8a'],
  ['Red', '#c0392b'],
  ['Blue', '#2563a8'],
  ['Green', '#2e7d4f'],
  ['Yellow', '#e8c33a'],
  ['Orange', '#e07b2e'],
  ['Pink', '#d98aa0'],
  ['Purple', '#6b4a8c'],
  ['Brown', '#6b4a2e'],
];

const BAMBU = ['PLA', 'PLA Matte', 'PLA Silk', 'PLA-CF', 'PETG', 'PETG-CF', 'ABS', 'ASA', 'PC', 'TPU 95A', 'PA-CF', 'PAHT-CF', 'PVA'];
const POLYTERRA = ['PLA+', 'PETG+'];

const rows = [];
for (const material of BAMBU) {
  for (const [color_name, color_hex] of COLORS) {
    rows.push({ brand: 'Bambu Lab', material, color_name, color_hex });
  }
}
for (const material of POLYTERRA) {
  for (const [color_name, color_hex] of COLORS) {
    rows.push({ brand: 'Polyterra', material, color_name, color_hex });
  }
}
rows.push(
  { brand: 'Polyterra', material: 'TPU', color_name: 'Black', color_hex: '#1a1a1a' },
  { brand: 'Polyterra', material: 'TPU', color_name: 'White', color_hex: '#f5f5f0' },
  { brand: 'Polyterra', material: 'PVA', color_name: 'Blue', color_hex: '#2563a8' },
  { brand: 'Polyterra', material: 'PVA', color_name: 'White', color_hex: '#f5f5f0' },
);

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '../seed/catalog.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(rows, null, 1) + '\n');
console.log(`wrote ${rows.length} catalog rows to ${out}`);
