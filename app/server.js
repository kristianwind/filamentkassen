import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

import { db, all, get, run, close } from './lib/db.js';
import * as auth from './lib/auth.js';
import { ensureSeeded } from './lib/seed.js';
import { bambuDevice, bambuHistory, bambuConfig } from './lib/bambu.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(__dirname, 'web');
// The panel publishes the rune's `default` container port (8080) to an
// allocated host port; PORT_<name> env vars carry the HOST port for
// advertising only, so the container must bind its own fixed port. Plain
// PORT is honored for local development (`PORT=8787 node server.js`).
const PORT = Number(process.env.PORT || 8080);

// ------------------------------------------------------------- boot

auth.applyEnvPassword();
ensureSeeded();

// ----------------------------------------------------------------- app

const app = new Hono();

const PUBLIC_PATHS = ['/', '/index.html', '/health'];

app.use('*', async (c, next) => {
  const url = c.req.path;
  if (!url.startsWith('/api/')) {
    // static + pages: anyone may open, the UI checks /api/session
    await next();
    return;
  }
  // usable before (or without) passkey verification
  const OPEN = ['/api/login', '/api/session', '/api/logout', '/api/passkey/assert'];
  if (OPEN.includes(url)) return next();
  const s = auth.sessionFrom(c);
  if (!s) return c.json({ error: 'Ikke logget ind' }, 401);
  if (auth.passkeyRequired() && !s.verified) {
    return c.json({ error: 'Bekræft med app-pass' }, 403);
  }
  return next();
});

// ---------------------------------------------------------------- static

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// ----------------------------------------------------------------- auth

app.post('/api/login', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  if (!body.password || !auth.passwordMatches(String(body.password))) {
    return c.json({ error: 'Forkert adgangskode' }, 401);
  }
  const needsPasskey = auth.passkeyRequired() && auth.hasPasskeys();
  auth.createSession(c, !needsPasskey);
  if (needsPasskey) {
    const { options, challenge } = await auth.webauthnAssertOptions(auth.originFor(c.req));
    return c.json({ ok: true, needsPasskey: true, challenge, options });
  }
  return c.json({ ok: true });
});

app.post('/api/logout', c => {
  auth.destroySession(c);
  return c.json({ ok: true });
});

app.get('/api/session', c => {
  const s = auth.sessionFrom(c);
  if (!s) return c.json({ ok: false });
  return c.json({
    ok: true,
    verified: Boolean(s.verified),
    passkeys: auth.passkeyList(),
    passkeyRequired: auth.passkeyRequired(),
  });
});

app.post('/api/passkey/options', async c => {
  const origin = auth.originFor(c.req);
  const { options, challenge } = await auth.webauthnRegisterOptions(origin);
  return c.json({ options, challenge });
});

app.post('/api/passkey/register', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  try {
    const credId = await auth.webauthnVerifyRegister(body.response, body.challenge, auth.originFor(c.req));
    return c.json({ ok: true, credId });
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
});

app.post('/api/passkey/assert', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  const s = auth.sessionFrom(c);
  if (!s) return c.json({ error: 'Ikke logget ind' }, 401);
  try {
    await auth.webauthnVerifyAssert(body.response, body.challenge, auth.originFor(c.req));
  } catch (e) {
    return c.json({ error: e.message }, 400);
  }
  auth.markVerified(s.token);
  return c.json({ ok: true });
});

app.delete('/api/passkey/:credId', c => {
  auth.webauthnDelete(c.req.param('credId'));
  return c.json({ ok: true, passkeys: auth.passkeyList() });
});

// -------------------------------------------------------------- helpers

function derive(r) {
  const full = Number(r.full_weight_g) || 0;
  const weight = Number(r.weight_g) || 0;
  r.status = weight <= 0 ? 'empty' : full > 0 && weight >= full * 0.98 ? 'full' : 'partial';
  r.percent = full > 0 ? Math.min(100, Math.round((100 * weight) / full)) : null;
  return r;
}

const MATERIALS = [
  'PLA', 'PLA Matte', 'PLA Silk', 'PLA-CF', 'PLA+', 'PLA-', 'PETG', 'PETG-CF', 'PETG+', 'ABS',
  'ASA', 'PC', 'TPU', 'TPU 95A', 'PA-CF', 'PAHT-CF', 'PPAHT-CF', 'PVA', 'PP', 'Other',
];

// Merge order: body wins where a key is present, otherwise the existing row.
// A key explicitly set to null in the body clears the field (e.g. location).
function spoolPayload(body = {}, ex = {}) {
  const v = (k) => (body[k] !== undefined ? body[k] : ex[k]);
  return {
    brand: String(v('brand') ?? '').trim(),
    material: String(v('material') ?? '').trim(),
    color_name: String(v('color_name') ?? '').trim(),
    color_hex: /^#[0-9a-fA-F]{6}$/.test(v('color_hex')) ? v('color_hex') : '#888888',
    diameter_mm: Number(v('diameter_mm')) > 0 ? Number(v('diameter_mm')) : 1.75,
    full_weight_g: Number.isFinite(Number(v('full_weight_g'))) ? Number(v('full_weight_g')) : 1000,
    weight_g: Math.max(0, Number.isFinite(Number(v('weight_g'))) ? Number(v('weight_g')) : 0),
    serial: String(v('serial') ?? '').trim(),
    barcode: String(v('barcode') ?? '').trim(),
    location_id: v('location_id') ? Number(v('location_id')) : null,
    notes: String(v('notes') ?? '').trim(),
  };
}

// ----------------------------------------------------------------- spools

app.get('/api/spools', c => {
  let rows = all(
    `SELECT s.*, l.name AS location_name
       FROM spools s LEFT JOIN locations l ON l.id = s.location_id
      ORDER BY s.updated_at DESC, s.id DESC`,
  ).map(derive);
  const q = (c.req.query('q') || '').toLowerCase();
  if (q) {
    rows = rows.filter(r =>
      [r.brand, r.material, r.color_name, r.serial, r.barcode, r.notes, r.location_name].join(' ').toLowerCase().includes(q),
    );
  }
  if (c.req.query('material')) rows = rows.filter(r => r.material === c.req.query('material'));
  if (c.req.query('status')) rows = rows.filter(r => r.status === c.req.query('status'));
  if (c.req.query('location')) rows = rows.filter(r => Number(r.location_id) === Number(c.req.query('location')));
  return c.json(rows);
});

app.post('/api/spools', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  if (!String(body.material || '').trim()) return c.json({ error: 'Materiale er påkrævet' }, 400);
  const p = spoolPayload(body);
  if (p.location_id && !get('SELECT id FROM locations WHERE id = ?', p.location_id)) p.location_id = null;
  const res = run(
    `INSERT INTO spools (brand, material, color_name, color_hex, diameter_mm, full_weight_g, weight_g, serial, barcode, location_id, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    p.brand, p.material, p.color_name, p.color_hex, p.diameter_mm,
    p.full_weight_g, p.weight_g, p.serial, p.barcode, p.location_id, p.notes,
  );
  const id = Number(res.lastInsertRowid);
  const row = get(`SELECT s.*, l.name AS location_name FROM spools s LEFT JOIN locations l ON l.id=s.location_id WHERE s.id = ?`, id);
  return c.json(derive(row), 201);
});

app.get('/api/spools/:id', c => {
  const row = get(
    `SELECT s.*, l.name AS location_name FROM spools s LEFT JOIN locations l ON l.id = s.location_id WHERE s.id = ?`,
    Number(c.req.param('id')),
  );
  if (!row) return c.json({ error: 'Rulle findes ikke' }, 404);
  const usage = all(
    `SELECT u.* FROM usage u WHERE u.spool_id = ? ORDER BY u.date DESC, u.id DESC LIMIT 10`,
    row.id,
  );
  return c.json({ ...derive(row), usage });
});

app.put('/api/spools/:id', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  const id = Number(c.req.param('id'));
  const existing = get('SELECT * FROM spools WHERE id = ?', id);
  if (!existing) return c.json({ error: 'Rulle findes ikke' }, 404);
  const p = spoolPayload(body, existing);
  run(
    `UPDATE spools SET brand=?, material=?, color_name=?, color_hex=?, diameter_mm=?,
       full_weight_g=?, weight_g=?, serial=?, barcode=?, location_id=?, notes=?, updated_at=datetime('now')
      WHERE id=?`,
    p.brand, p.material, p.color_name, p.color_hex, p.diameter_mm,
    p.full_weight_g, p.weight_g, p.serial, p.barcode, p.location_id, p.notes, id,
  );
  return c.json({ ok: true });
});

app.delete('/api/spools/:id', c => {
  const res = run('DELETE FROM spools WHERE id = ?', Number(c.req.param('id')));
  if (!res.changes) return c.json({ error: 'Rulle findes ikke' }, 404);
  return c.json({ ok: true });
});

app.post('/api/spools/:id/use', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  const id = Number(c.req.param('id'));
  const spool = get('SELECT * FROM spools WHERE id = ?', id);
  if (!spool) return c.json({ error: 'Rulle findes ikke' }, 404);
  const grams = Math.round(Number(body.grams) || 0);
  if (!(grams > 0)) return c.json({ error: 'Antal gram skal være over 0' }, 400);
  run(
    'INSERT INTO usage (spool_id, grams, date, note, printer, ref) VALUES (?, ?, ?, ?, ?, ?)',
    id, grams, body.date || new Date().toISOString().slice(0, 10),
    String(body.note || '').slice(0, 500), String(body.printer || '').slice(0, 200), String(body.ref || '').slice(0, 200),
  );
  const remaining = Math.max(0, spool.weight_g - grams);
  run(`UPDATE spools SET weight_g = ?, updated_at = datetime('now') WHERE id = ?`, remaining, id);
  return c.json({ ok: true, remaining_g: remaining });
});

app.post('/api/spools/:id/refill', async c => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Forkert anmodning' }, 400);
  }
  const id = Number(c.req.param('id'));
  const spool = get('SELECT * FROM spools WHERE id = ?', id);
  if (!spool) return c.json({ error: 'Rulle findes ikke' }, 404);
  const grams = Math.round(Number(body.grams) || 0);
  if (!(grams > 0)) return c.json({ error: 'Antal gram skal være over 0' }, 400);
  const newWeight = spool.weight_g + grams;
  run(`UPDATE spools SET weight_g = ?, updated_at = datetime('now') WHERE id = ?`, newWeight, id);
  return c.json({ ok: true, weight_g: newWeight });
});

app.get('/api/spools/:id/qr', async c => {
  const id = Number(c.req.param('id'));
  const spool = get('SELECT * FROM spools WHERE id = ?', id);
  if (!spool) return c.json({ error: 'Rulle findes ikke' }, 404);
  const origin = auth.originFor(c.req);
  const content = `${origin}/s/${id}`;
  const svg = await QRCode.toString(content, { type: 'svg', width: Number(c.req.query('w') || 300), margin: 1 });
  return c.json({ svg, content });
});

app.get('/spool/:id/label', async c => {
  const id = Number(c.req.param('id'));
  const row = get(
    `SELECT s.*, l.name AS location_name FROM spools s LEFT JOIN locations l ON l.id = s.location_id WHERE s.id = ?`,
    id,
  );
  if (!row) return c.text('Not found', 404);
  const r = derive(row);
  const origin = auth.originFor(c.req);
  const content = `${origin}/s/${id}`;
  const svg = await QRCode.toString(content, { type: 'svg', width: 220, margin: 0.5 });
  const name = [r.brand, r.material, r.color_name].filter(Boolean).join(' ');
  const html = `<!doctype html><html lang="da"><head><meta charset="utf-8"><title>Etiket – ${name}</title>
<style>
  @page { margin: 8mm; }
  body { font-family: -apple-system, system-ui, sans-serif; display: flex; gap: 12px; align-items: center; }
  .qr { width: 90mm; height: 90mm; }
  .qr svg { width: 100%; height: 100%; }
  .info { font-size: 13px; line-height: 1.5; }
  .info h1 { font-size: 16px; margin: 0 0 4px; }
</style></head><body>
<div class="qr">${svg}</div>
<div class="info"><h1>${name}</h1><div>${esc(r.location_name || '')}</div><div>Scan med Filamentkassen</div></div>
<script>setTimeout(() => window.print(), 400)</script>
</body></html>`;
  c.header('Content-Type', 'text/html; charset=utf-8');
  return c.body(html);
});

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// -------------------------------------------------------------- locations

app.get('/api/locations', c => {
  const rows = all(
    `SELECT l.*, COUNT(s.id) AS spool_count
       FROM locations l LEFT JOIN spools s ON s.location_id = l.id
      GROUP BY l.id ORDER BY l.name COLLATE NOCASE`,
  );
  return c.json(rows);
});

app.post('/api/locations', async c => {
  const body = await c.req.json().catch(() => null);
  if (!body || !String(body.name || '').trim()) return c.json({ error: 'Navn er påkrævet' }, 400);
  const kind = ['box', 'shelf', 'drawer', 'printer', 'other'].includes(body.kind) ? body.kind : 'box';
  try {
    const res = run('INSERT INTO locations (name, kind, notes) VALUES (?, ?, ?)', String(body.name).trim(), kind, String(body.notes || '').slice(0, 500));
    return c.json({ ok: true, id: Number(res.lastInsertRowid) });
  } catch {
    return c.json({ error: 'Pladsen findes allerede' }, 400);
  }
});

app.delete('/api/locations/:id', c => {
  const id = Number(c.req.param('id'));
  if (all('SELECT id FROM spools WHERE location_id = ?', id).length) {
    return c.json({ error: 'Der står stadig ruller i pladsen' }, 400);
  }
  const res = run('DELETE FROM locations WHERE id = ?', id);
  if (!res.changes) return c.json({ error: 'Pladsen findes ikke' }, 404);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- catalog

app.get('/api/catalog', c => {
  let rows = all(`SELECT * FROM catalog ORDER BY brand COLLATE NOCASE, material COLLATE NOCASE, color_name COLLATE NOCASE`);
  const q = (c.req.query('q') || '').toLowerCase();
  if (q) {
    rows = rows.filter(r =>
      [r.brand, r.material, r.color_name, r.model, r.barcode].join(' ').toLowerCase().includes(q),
    );
  }
  if (c.req.query('brand')) rows = rows.filter(r => r.brand === c.req.query('brand'));
  return c.json(rows);
});

app.post('/api/catalog', async c => {
  const body = await c.req.json().catch(() => null);
  if (!body || !body.brand || !body.material || !body.color_name) {
    return c.json({ error: 'Brand, materiale og farve er påkrævet' }, 400);
  }
  const res = run(
    'INSERT INTO catalog (brand, material, color_name, color_hex, model, barcode, url) VALUES (?, ?, ?, ?, ?, ?, ?)',
    String(body.brand).trim(), String(body.material).trim(), String(body.color_name).trim(),
    /^#[0-9a-fA-F]{6}$/.test(body.color_hex) ? body.color_hex : '#888888',
    String(body.model || '').slice(0, 200), String(body.barcode || '').slice(0, 100), String(body.url || '').slice(0, 500),
  );
  return c.json({ ok: true, id: Number(res.lastInsertRowid) });
});

app.put('/api/catalog/:id', async c => {
  const body = await c.req.json().catch(() => null);
  const id = Number(c.req.param('id'));
  if (!body || !get('SELECT id FROM catalog WHERE id = ?', id)) return c.json({ error: 'Arkivpost findes ikke' }, 404);
  run(
    'UPDATE catalog SET brand=?, material=?, color_name=?, color_hex=?, model=?, barcode=?, url=? WHERE id=?',
    String(body.brand || '').trim(), String(body.material || '').trim(), String(body.color_name || '').trim(),
    /^#[0-9a-fA-F]{6}$/.test(body.color_hex) ? body.color_hex : '#888888',
    String(body.model || '').slice(0, 200), String(body.barcode || '').slice(0, 100), String(body.url || '').slice(0, 500), id,
  );
  return c.json({ ok: true });
});

app.delete('/api/catalog/:id', c => {
  run('DELETE FROM catalog WHERE id = ?', Number(c.req.param('id')));
  return c.json({ ok: true });
});

// Lookup a scanned code: own label → spool barcode → catalog barcode → unknown.
// The code is base64url-encoded by the client so that URLs and slashes survive
// the path; a raw string (no /, spaces) is also accepted.
app.get('/api/lookup/*', c => {
  // Hono 4.13 does not expose the wildcard via c.req.param('*'), so take the
  // path suffix directly. The client base64url-encodes codes (URLs survive the
  // path), so also try the decoded form after the raw one. Raw barcodes like
  // POLY-RED-01 must match un-decoded even though they look like base64url.
  const raw = c.req.path.slice('/api/lookup/'.length);
  if (!raw) return c.json({ error: 'Ingen kode' }, 400);
  const candidates = [raw];
  if (/^[A-Za-z0-9_-]{8,}={0,2}$/.test(raw) && /[a-z]/i.test(raw)) {
    try {
      const d = Buffer.from(raw, 'base64url').toString('utf8');
      if (d && d !== raw && !d.includes('\u0000')) candidates.push(d);
    } catch {}
  }
  const find = code => {
    const labelMatch = code.match(/\/s\/(\d+)/);
    if (labelMatch) {
      const spool = get(`SELECT s.*, l.name AS location_name FROM spools s LEFT JOIN locations l ON l.id=s.location_id WHERE s.id = ?`, Number(labelMatch[1]));
      return spool ? { type: 'spool', spool: derive(spool) } : { type: 'unknown', code };
    }
    const spool = get(`SELECT s.*, l.name AS location_name FROM spools s LEFT JOIN locations l ON l.id=s.location_id WHERE s.barcode = ? AND s.barcode != ''`, code);
    if (spool) return { type: 'spool', spool: derive(spool) };
    const entry = get(`SELECT * FROM catalog WHERE barcode = ? AND barcode != ''`, code);
    if (entry) return { type: 'catalog', entry };
    return null;
  };
  for (const code of candidates) {
    const hit = find(code);
    if (hit) return c.json(hit);
  }
  return c.json({ type: 'unknown', code: raw });
});

// ------------------------------------------------------------------ bambu

app.get('/api/bambu/status', c => {
  const cfg = bambuConfig();
  return c.json({
    configured: Boolean(cfg.host),
    host: cfg.host,
    hasAccessCode: Boolean(cfg.access_code),
  });
});

app.post('/api/bambu/test', async c => {
  try {
    const device = await bambuDevice();
    return c.json({ ok: true, device });
  } catch (e) {
    return c.json({ ok: false, error: e.message });
  }
});

app.get('/api/bambu/history', async c => {
  try {
    const limit = Math.min(100, Number(c.req.query('limit') || 30));
    const history = await bambuHistory(limit);
    return c.json({ ok: true, history });
  } catch (e) {
    return c.json({ ok: false, error: e.message });
  }
});

// ------------------------------------------------------------------ stats

app.get('/api/stats', c => {
  const spools = all('SELECT * FROM spools');
  const byBrand = {};
  const byMaterial = {};
  let totalG = 0;
  let full = 0, partial = 0, empty = 0;
  for (const s of spools) {
    const r = derive(s);
    totalG += r.weight_g || 0;
    if (r.brand) byBrand[r.brand] = (byBrand[r.brand] || 0) + 1;
    if (r.material) byMaterial[r.material] = (byMaterial[r.material] || 0) + 1;
    if (r.status === 'full') full++;
    else if (r.status === 'partial') partial++;
    else empty++;
  }
  const lowStock = spools.map(derive).filter(r => r.status === 'partial' && r.percent !== null && r.percent <= 30)
    .sort((a, b) => a.percent - b.percent).slice(0, 8);
  const recentUsage = all(
    `SELECT u.*, s.brand, s.material, s.color_name
       FROM usage u JOIN spools s ON s.id = u.spool_id
      ORDER BY u.date DESC, u.id DESC LIMIT 10`,
  );
  const locations = all(`SELECT l.*, COUNT(s.id) AS spool_count FROM locations l LEFT JOIN spools s ON s.location_id=l.id GROUP BY l.id ORDER BY l.name COLLATE NOCASE`);
  return c.json({
    counts: { total: spools.length, full, partial, empty },
    totalGrams: totalG,
    byBrand,
    byMaterial,
    lowStock,
    recentUsage,
    locations,
    materials: MATERIALS,
  });
});

// --------------------------------------------------------- backup & misc

app.get('/api/export', c => {
  const data = {
    version: 1,
    exportedAt: new Date().toISOString(),
    spools: all(
      `SELECT s.*, l.name AS location_name FROM spools s LEFT JOIN locations l ON l.id = s.location_id ORDER BY s.id`,
    ),
    locations: all('SELECT * FROM locations ORDER BY id'),
    catalog: all('SELECT * FROM catalog ORDER BY id'),
    usage: all('SELECT * FROM usage ORDER BY id'),
  };
  c.header('Content-Disposition', 'attachment; filename="filamentkassen-backup.json"');
  return c.json(data);
});

app.post('/api/import', async c => {
  const body = await c.req.json().catch(() => null);
  if (!body || body.version !== 1 || !Array.isArray(body.spools)) {
    return c.json({ error: 'Ugyldig backup-fil' }, 400);
  }
  run('DELETE FROM usage');
  run('DELETE FROM spools');
  for (const l of body.locations || []) {
    try {
      run('INSERT INTO locations (name, kind, notes) VALUES (?, ?, ?)', l.name, l.kind || 'box', l.notes || '');
    } catch {}
  }
  const locByName = new Map(all('SELECT id, name FROM locations').map(r => [r.name, r.id]));
  const spoolMap = new Map();
  for (const s of body.spools) {
    const res = run(
      `INSERT INTO spools (id, brand, material, color_name, color_hex, diameter_mm, full_weight_g, weight_g, serial, barcode, location_id, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id, s.brand, s.material, s.color_name, s.color_hex, s.diameter_mm, s.full_weight_g, s.weight_g,
      s.serial, s.barcode, s.location_name ? locByName.get(s.location_name) ?? null : null, s.notes, s.created_at, s.updated_at,
    );
    spoolMap.set(s.id, Number(res.lastInsertRowid));
  }
  for (const u of body.usage || []) {
    const spoolId = spoolMap.get(u.spool_id);
    if (spoolId) run('INSERT INTO usage (spool_id, grams, date, note, printer, ref) VALUES (?, ?, ?, ?, ?, ?)', spoolId, u.grams, u.date, u.note, u.printer, u.ref);
  }
  return c.json({ ok: true, spools: body.spools.length });
});

app.get('/api/meta', c => c.json({
  app: 'Filamentkassen',
  version: '1.0.0',
  origin: auth.originFor(c.req),
}));

app.get('/health', c => c.json({ ok: true }));

// ------------------------------------------------------------ static (last)
// Registered after all API routes so the wildcard does not shadow them.

app.get('*', c => {
  const url = c.req.path;
  let file = url === '/' ? '/index.html' : url;
  file = file.replace(/^\/+/, '');
  const full = path.join(WEB, path.normalize(file));
  if (!full.startsWith(WEB) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    return c.text('Not found', 404);
  }
  c.header('Content-Type', MIME[path.extname(full)] || 'application/octet-stream');
  c.header('Cache-Control', 'no-cache');
  return c.body(fs.readFileSync(full));
});

// ------------------------------------------------------------------ boot

const server = serve({ fetch: app.fetch, port: PORT }, info => {
  console.log(`Listening on :${info.port}`);
});

function shutdown(reason) {
  console.log(`shutting down (${reason})`);
  server.close(() => {
    try {
      close();
    } catch {}
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
