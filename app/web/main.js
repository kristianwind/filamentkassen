// Filamentkassen – klient (vanilla SPA, bundlet med esbuild)
import { BrowserMultiFormatReader } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';

const $ = sel => document.querySelector(sel);
const main = $('#main');
const tabs = $('#tabs');

const TPL = id => {
  const el = document.getElementById('tpl-' + id).content.cloneNode(true);
  return el;
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function flash(msg, ms = 2200) {
  const old = document.querySelector('.flash');
  if (old) old.remove();
  const d = document.createElement('div');
  d.className = 'flash';
  d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error((data && data.error) || `Fejl ${res.status}`);
  return data;
}

// WebAuthn credentials carry ArrayBuffers, which JSON.stringify silently drops.
// SimpleWebAuthn v13 wants a plain object with base64url binary fields.
function b64url(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function serializeAssertion(cred) {
  return {
    id: cred.id,
    rawId: b64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: b64url(cred.response.clientDataJSON),
      authenticatorData: b64url(cred.response.authenticatorData),
      signature: b64url(cred.response.signature),
      ...(cred.response.userHandle ? { userHandle: b64url(cred.response.userHandle) } : {}),
    },
  };
}

function serializeAttestation(cred) {
  return {
    id: cred.id,
    rawId: b64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: b64url(cred.response.clientDataJSON),
      attestationObject: b64url(cred.response.attestationObject),
      ...(cred.response.transports ? { transports: cred.response.transports } : {}),
    },
  };
}

// ----------------------------------------------------------------- state

const state = {
  view: 'dashboard',
  session: null,
  materials: [],
  brands: [],
  colors: [],
  spool: null,        // currently open spool detail
  scanControls: null,
  scanner: null,
};

const TABS = [
  ['dashboard', 'Oversigt'],
  ['spools', 'Ruller'],
  ['locations', 'Kasser'],
  ['catalog', 'Arkiv'],
  ['scanner', 'Scanner'],
  ['settings', 'Indstillinger'],
];

function renderTabs() {
  if (!tabs.childElementCount) {
    for (const [id, label] of TABS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.dataset.view = id;
      button.onclick = () => go(id);
      tabs.appendChild(button);
    }
  }
  for (const button of tabs.children) {
    if (button.dataset.view === state.view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  tabs.hidden = false;
}

function go(view) {
  stopScanner();
  state.view = view;
  renderTabs();
  VIEWS[view]();
}

const VIEWS = {
  dashboard: vDashboard,
  spools: vSpools,
  locations: vLocations,
  catalog: vCatalog,
  scanner: vScanner,
  settings: vSettings,
};

// ------------------------------------------------------------------ meta

function statusLabel(s) { return { full: 'Fuld', partial: 'Delvist', empty: 'Tom' }[s] || s; }

function swatch(hex) {
  const s = document.createElement('span');
  s.className = 'swatch';
  s.style.background = hex || '#888888';
  return s;
}

async function loadMeta() {
  const [spools, catalog] = await Promise.all([api('/api/spools'), api('/api/catalog')]);
  state.materials = [...new Set([...state.materials, ...spools.map(s => s.material), ...catalog.map(c => c.material)].filter(Boolean))].sort();
  state.brands = [...new Set([...spools.map(s => s.brand), ...catalog.map(c => c.brand)].filter(Boolean))].sort();
  state.colors = [...new Set(catalog.map(c => c.color_name).filter(Boolean))].sort();
  const dm = $('#dl-materials'), db = $('#dl-brands'), dc = $('#dl-colors');
  dm.innerHTML = state.materials.map(m => `<option value="${esc(m)}">`).join('');
  db.innerHTML = state.brands.map(b => `<option value="${esc(b)}">`).join('');
  dc.innerHTML = state.colors.map(c => `<option value="${esc(c)}">`).join('');
}

// ------------------------------------------------------------------ auth

let pendingChallenge = null;

function showLogin() {
  main.innerHTML = '';
  main.appendChild(TPL('login'));
  tabs.hidden = true;
  $('#login-pw').focus();
  $('#login-form').onsubmit = async e => {
    e.preventDefault();
    $('#login-err').hidden = true;
    try {
      const r = await api('/api/login', { method: 'POST', body: { password: $('#login-pw').value } });
      if (r.needsPasskey) {
        pendingChallenge = r.challenge;
        $('#login-passkey').hidden = false;
        $('#login-passkey').dataset.options = JSON.stringify(r.options);
      } else {
        await enterApp();
      }
    } catch (err) {
      const el = $('#login-err');
      el.textContent = err.message;
      el.hidden = false;
    }
  };
  $('#login-verify').onclick = async () => {
    try {
      const options = JSON.parse($('#login-passkey').dataset.options);
      const cred = await navigator.credentials.get({ publicKey: options });
      await api('/api/passkey/assert', { method: 'POST', body: { response: serializeAssertion(cred), challenge: pendingChallenge } });
      await enterApp();
    } catch (err) {
      const el = $('#login-err');
      el.textContent = 'App-pass: ' + err.message;
      el.hidden = false;
    }
  };
}

async function enterApp() {
  state.session = await api('/api/session');
  await loadMeta();
  go('dashboard');
}

// -------------------------------------------------------------- dashboard

async function vDashboard() {
  main.innerHTML = '';
  main.appendChild(TPL('dashboard'));
  const s = await api('/api/stats');
  const cards = [
    [s.counts.total, 'Ruller i alt'],
    [s.counts.full, 'Fulde ruller'],
    [s.counts.partial, 'Delvist brugt'],
    [s.counts.empty, 'Tomme'],
    [Math.round(s.totalGrams / 1000) + ' kg', 'Filament tilbage'],
  ];
  $('#dash-cards').innerHTML = cards.map(([n, l]) => `<div class="card"><div class="num">${esc(n)}</div><div class="lbl">${esc(l)}</div></div>`).join('');

  $('#dash-low').innerHTML = s.lowStock.length
    ? s.lowStock.map(sp => spoolRow(sp)).join('')
    : '<p class="empty-note">Ingen ruller under 30 %</p>';
  $('#dash-low').querySelectorAll('.list-item').forEach(el => (el.onclick = () => openSpool(Number(el.dataset.id))));

  $('#dash-recent').innerHTML = s.recentUsage.length
    ? s.recentUsage.map(u =>
        `<div class="usage-row"><span>${esc(u.date)} · ${esc(u.brand)} ${esc(u.material)} ${esc(u.color_name)}</span><span class="g">${esc(u.grams)} g</span></div>`).join('')
    : '<p class="empty-note">Ingen logget forbrug endnu</p>';

  const brandHtml = Object.entries(s.byBrand).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<div class="usage-row"><span>${esc(k)}</span><span class="g">${v}</span></div>`).join('');
  $('#dash-brand').innerHTML = brandHtml || '<p class="empty-note">–</p>';
  const matHtml = Object.entries(s.byMaterial).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<div class="usage-row"><span>${esc(k)}</span><span class="g">${v}</span></div>`).join('');
  $('#dash-material').innerHTML = matHtml || '<p class="empty-note">–</p>';
  $('#dash-loc').innerHTML = s.locations.length
    ? s.locations.map(l => `<div class="usage-row"><span>${esc(l.name)} <span class="muted small">(${esc(l.kind)})</span></span><span class="g">${l.spool_count}</span></div>`).join('')
    : '<p class="empty-note">Ingen pladser – opret dem under “Kasser”</p>';
}

function spoolRow(sp) {
  return `<div class="list-item" data-id="${sp.id}">
    ${swatchHtml(sp.color_hex)}
    <div class="grow">
      <div class="t">${esc(sp.brand || '')} ${esc(sp.material)} ${esc(sp.color_name)}</div>
      <div class="s">${esc(sp.location_name || 'uden for')} · ${sp.percent !== null ? sp.percent + ' %' : statusLabel(sp.status)}</div>
    </div>
    <span class="badge ${esc(sp.status)}">${statusLabel(sp.status)}</span>
  </div>`;
}

function swatchHtml(hex) {
  return `<span class="swatch" style="background:${esc(hex || '#888888')}"></span>`;
}

// ------------------------------------------------------------------ spools

async function vSpools() {
  main.innerHTML = '';
  main.appendChild(TPL('spools'));
  await fillSpoolFilters();
  const refresh = async () => {
    const q = $('#spool-q').value, m = $('#spool-material').value, st = $('#spool-status').value, l = $('#spool-loc').value;
    const params = new URLSearchParams();
    if (q) params.set('q', q); if (m) params.set('material', m); if (st) params.set('status', st); if (l) params.set('location', l);
    const rows = await api('/api/spools?' + params);
    const el = $('#spool-list');
    el.innerHTML = rows.map(spoolRow).join('') || '<p class="empty-note">Ingen ruller – tilføj din første!</p>';
    el.querySelectorAll('.list-item').forEach(item => (item.onclick = () => openSpool(Number(item.dataset.id))));
  };
  ['spool-q', 'spool-material', 'spool-status', 'spool-loc'].forEach(id => {
    $('#' + id).onchange = refresh;
  });
  $('#spool-q').oninput = refresh;
  $('#spool-new').onclick = () => openSpoolForm();
  await refresh();
}

async function fillSpoolFilters() {
  const [locs] = await Promise.all([api('/api/locations')]);
  const mats = [...new Set(state.materials)].sort();
  $('#spool-material').innerHTML = '<option value="">Alt materiale</option>' + mats.map(m => `<option>${esc(m)}</option>`).join('');
  $('#spool-loc').innerHTML = '<option value="">Alle pladser</option>' + locs.map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join('');
}

function openSpoolForm(prefill = {}) {
  const modal = openModal('spool-form');
  const locs = api('/api/locations');
  const sel = $('#sf-loc');
  locs.then(list => {
    sel.innerHTML = '<option value="">– ingen –</option>' + list.map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join('');
    if (prefill.location_id) sel.value = String(prefill.location_id);
  });
  const mats = $('#sf-material');
  mats.innerHTML = '<option value="">Vælg materiale…</option>' + state.materials.map(m => `<option>${esc(m)}</option>`).join('');

  const set = (id, v) => { $(id).value = v ?? ''; };
  set('#sf-brand', prefill.brand);
  set('#sf-color-name', prefill.color_name);
  set('#sf-color-hex', prefill.color_hex || '#888888');
  set('#sf-full-weight', prefill.full_weight_g ?? 1000);
  set('#sf-weight', prefill.weight_g ?? 0);
  set('#sf-diameter', prefill.diameter_mm ?? 1.75);
  set('#sf-barcode', prefill.barcode);
  set('#sf-serial', prefill.serial);
  set('#sf-notes', prefill.notes);
  $('#sf-material').value = prefill.material || '';
  if (prefill.material && !mats.value) {
    const o = document.createElement('option');
    o.value = prefill.material;
    o.textContent = prefill.material;
    mats.prepend(o);
    mats.value = prefill.material;
  }

  $('#spool-form-cancel').onclick = closeModals;
  modal.onclick = e => { if (e.target === modal) closeModals(); };
  $('#spool-form').onsubmit = async e => {
    e.preventDefault();
    const body = {
      brand: $('#sf-brand').value,
      material: $('#sf-material').value,
      color_name: $('#sf-color-name').value,
      color_hex: $('#sf-color-hex').value,
      diameter_mm: Number($('#sf-diameter').value),
      full_weight_g: Number($('#sf-full-weight').value),
      weight_g: Number($('#sf-weight').value),
      barcode: $('#sf-barcode').value,
      serial: $('#sf-serial').value,
      location_id: sel.value ? Number(sel.value) : null,
      notes: $('#sf-notes').value,
    };
    try {
      if (prefill.id) {
        await api(`/api/spools/${prefill.id}`, { method: 'PUT', body });
        flash('Rulle opdateret');
      } else {
        await api('/api/spools', { method: 'POST', body });
        flash('Rulle oprettet');
      }
      closeModals();
      await loadMeta();
      if (state.view === 'spools') vSpools();
      else if (state.view === 'dashboard') vDashboard();
    } catch (err) { flash(err.message); }
  };
}

function openModal(template) {
  const modal = TPL(template).querySelector('.modal');
  closeModals();
  document.body.appendChild(modal);
  return modal;
}

function closeModals() {
  document.querySelectorAll('.modal').forEach(m => m.remove());
}

async function openSpool(id) {
  const sp = await api(`/api/spools/${id}`);
  state.spool = sp;
  const modal = openModal('spool-detail');

  $('#sd-swatch').style.background = sp.color_hex;
  $('#sd-name').textContent = [sp.brand, sp.material, sp.color_name].filter(Boolean).join(' ');
  $('#sd-meta').textContent = [sp.diameter_mm + ' mm', sp.location_name || 'uden for', sp.barcode && 'barcode ' + sp.barcode, sp.serial && 'lot ' + sp.serial].filter(Boolean).join(' · ');
  $('#sd-status').textContent = statusLabel(sp.status);
  $('#sd-status').className = 'badge ' + sp.status;
  $('#sd-bar').style.width = (sp.percent ?? 0) + '%';
  $('#sd-weight').textContent = sp.weight_g;
  $('#sd-full-weight').textContent = sp.full_weight_g;
  $('#sd-usage').innerHTML = sp.usage.length
    ? sp.usage.map(u => `<div class="usage-row"><span>${esc(u.date)}${u.printer ? ' · ' + esc(u.printer) : ''}${u.note ? ' · ' + esc(u.note) : ''}</span><span class="g">${esc(u.grams)} g</span></div>`).join('')
    : '<p class="empty-note">Ingen forbrug logget</p>';

  const qr = await api(`/api/spools/${sp.id}/qr?w=160`);
  $('#sd-qr').innerHTML = qr.svg;
  $('#sd-label-link').href = `/spool/${sp.id}/label`;

  const use = async grams => {
    try {
      await api(`/api/spools/${sp.id}/use`, { method: 'POST', body: { grams } });
      flash(`Logget ${grams} g forbrug`);
      openSpool(sp.id);
    } catch (err) { flash(err.message); }
  };
  $('#sd-use-50').onclick = () => use(50);
  $('#sd-use-100').onclick = () => use(100);
  $('#sd-use-250').onclick = () => use(250);
  $('#sd-use-form').onsubmit = e => { e.preventDefault(); use(Number($('#sd-use-g').value)); };
  $('#sd-refill').onclick = async () => {
    const g = prompt('Tilsæt antal gram:');
    if (g && Number(g) > 0) {
      await api(`/api/spools/${sp.id}/refill`, { method: 'POST', body: { grams: Number(g) } }).catch(e => flash(e.message));
      openSpool(sp.id);
    }
  };
  $('#sd-edit').onclick = () => openSpoolForm(sp);
  $('#sd-delete').onclick = async () => {
    if (!confirm('Slet denne rulle og alt dens forbrugslog?')) return;
    await api(`/api/spools/${sp.id}`, { method: 'DELETE' }).catch(e => flash(e.message));
    closeModals();
    flash('Slettet');
    await loadMeta();
    if (state.view === 'spools') vSpools(); else if (state.view === 'dashboard') vDashboard();
  };
  $('#sd-close').onclick = closeModals;
  modal.onclick = e => { if (e.target === modal) closeModals(); };
}

// -------------------------------------------------------------- locations

async function vLocations() {
  main.innerHTML = '';
  main.appendChild(TPL('locations'));
  const refresh = async () => {
    const rows = await api('/api/locations');
    const el = $('#loc-list');
    el.innerHTML = rows.map(l => `<div class="list-item" data-id="${l.id}">
      <div class="grow"><div class="t">${esc(l.name)}</div><div class="s">${esc(l.kind)} · ${l.spool_count} ruller</div></div>
      <button class="danger" data-del="${l.id}">Slet</button></div>`).join('') || '<p class="empty-note">Ingen pladser endnu</p>';
    el.querySelectorAll('[data-del]').forEach(b => (b.onclick = async e => {
      e.stopPropagation();
      if (!confirm('Slet pladsen?')) return;
      try { await api(`/api/locations/${b.dataset.del}`, { method: 'DELETE' }); flash('Slettet'); refresh(); }
      catch (err) { flash(err.message); }
    }));
  };
  $('#loc-form').onsubmit = async e => {
    e.preventDefault();
    try {
      await api('/api/locations', { method: 'POST', body: { name: $('#loc-name').value, kind: $('#loc-kind').value } });
      $('#loc-name').value = '';
      flash('Plads oprettet');
      refresh();
    } catch (err) { flash(err.message); }
  };
  await refresh();
}

// ----------------------------------------------------------------- catalog

async function vCatalog() {
  main.innerHTML = '';
  main.appendChild(TPL('catalog'));
  const brands = [...new Set(state.brands)].sort();
  $('#cat-brand').innerHTML = '<option value="">Alle mærker</option>' + brands.map(b => `<option>${esc(b)}</option>`).join('');
  const refresh = async () => {
    const params = new URLSearchParams();
    if ($('#cat-q').value) params.set('q', $('#cat-q').value);
    if ($('#cat-brand').value) params.set('brand', $('#cat-brand').value);
    const rows = await api('/api/catalog?' + params);
    $('#cat-list').innerHTML = rows.map(r => `<div class="list-item" data-id="${r.id}">
      ${swatchHtml(r.color_hex)}
      <div class="grow"><div class="t">${esc(r.brand)} ${esc(r.material)} ${esc(r.color_name)}</div>
      <div class="s">${esc(r.model || '')} ${r.barcode ? '· barcode ' + esc(r.barcode) : ''}</div></div>
      <button data-edit="${r.id}">Rediger</button>
      <button class="danger" data-del="${r.id}">Slet</button></div>`).join('') || '<p class="empty-note">Arkivet er tomt</p>';
    $('#cat-list').querySelectorAll('[data-edit]').forEach(b => (b.onclick = e => { e.stopPropagation(); openCatalogForm(rows.find(r => String(r.id) === b.dataset.edit)); }));
    $('#cat-list').querySelectorAll('[data-del]').forEach(b => (b.onclick = async e => {
      e.stopPropagation();
      if (!confirm('Slet arkivposten?')) return;
      await api(`/api/catalog/${b.dataset.del}`, { method: 'DELETE' }).catch(err => flash(err.message));
      flash('Slettet'); refresh();
    }));
    $('#cat-list').querySelectorAll('.list-item').forEach(it => (it.onclick = e => {
      if (e.target.tagName === 'BUTTON') return;
      const r = rows.find(x => String(x.id) === it.dataset.id);
      openSpoolForm({ brand: r.brand, material: r.material, color_name: r.color_name, color_hex: r.color_hex, barcode: r.barcode });
    }));
  };
  $('#cat-q').oninput = refresh;
  $('#cat-brand').onchange = refresh;
  $('#cat-new').onclick = () => openCatalogForm();
  await refresh();
}

function openCatalogForm(row) {
  const modal = openModal('catalog-form');
  if (row) {
    $('#cf-id').value = row.id;
    $('#cf-brand').value = row.brand;
    $('#cf-material').value = row.material;
    $('#cf-color-name').value = row.color_name;
    $('#cf-color-hex').value = row.color_hex || '#888888';
    $('#cf-model').value = row.model;
    $('#cf-barcode').value = row.barcode;
    $('#cf-url').value = row.url;
    $('#cat-form-title').textContent = 'Rediger arkivpost';
  }
  $('#cat-form-cancel').onclick = closeModals;
  modal.onclick = e => { if (e.target === modal) closeModals(); };
  $('#cat-form').onsubmit = async e => {
    e.preventDefault();
    const body = {
      brand: $('#cf-brand').value, material: $('#cf-material').value, color_name: $('#cf-color-name').value,
      color_hex: $('#cf-color-hex').value, model: $('#cf-model').value, barcode: $('#cf-barcode').value, url: $('#cf-url').value,
    };
    try {
      if ($('#cf-id').value) await api(`/api/catalog/${$('#cf-id').value}`, { method: 'PUT', body });
      else await api('/api/catalog', { method: 'POST', body });
      flash('Gemt');
      closeModals();
      await loadMeta();
      vCatalog();
    } catch (err) { flash(err.message); }
  };
}

// ----------------------------------------------------------------- scanner

function ensureScanner() {
  if (state.scanner) return state.scanner;
  const hints = new Map([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE, BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E, BarcodeFormat.CODE_128]]]);
  state.scanner = new BrowserMultiFormatReader(hints, { delayBetweenScanAttempts: 250 });
  return state.scanner;
}

async function startScanner() {
  const video = $('#scan-video');
  const overlay = $('#scan-overlay');
  try {
    overlay.textContent = 'Starte kamera…';
    const scanner = ensureScanner();
    state.scanControls = await scanner.decodeFromVideoElement(video, (result, err) => {
      if (result) {
        overlay.textContent = '';
        stopScanner();
        handleCode(result.getText());
      } else if (err && !err.message?.includes('not found')) {
        // keep quiet while scanning
      }
    });
    overlay.textContent = 'Ret telefonen mod kode';
    flash('Scanner kører');
  } catch (e) {
    overlay.textContent = 'Kunne ikke starte kamera: ' + e.message;
  }
}

function stopScanner() {
  try { state.scanControls?.stop?.(); } catch {}
  state.scanControls = null;
  const video = $('#scan-video');
  if (video?.srcObject) { video.srcObject.getTracks().forEach(t => t.stop()); video.srcObject = null; }
}

async function handleCode(code) {
  const out = $('#scan-result');
  out.innerHTML = `<p class="muted small">Slår op: ${esc(code)}</p>`;
  try {
    const enc = btoa(unescape(encodeURIComponent(code))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const r = await api('/api/lookup/' + enc);
    if (r.type === 'spool') {
      out.innerHTML = `<div class="card"><h2>Rulle fundet</h2><div class="list-item">${swatchHtml(r.spool.color_hex)}<div class="grow"><div class="t">${esc(r.spool.brand)} ${esc(r.spool.material)} ${esc(r.spool.color_name)}</div><div class="s">${esc(r.spool.location_name || '')} · ${statusLabel(r.spool.status)}</div></div></div>
        <div class="row-inline"><button class="primary" id="scan-open">Åbn rulle</button><button id="scan-log">Log forbrug…</button></div></div>`;
      $('#scan-open').onclick = () => openSpool(r.spool.id);
      $('#scan-log').onclick = () => openSpool(r.spool.id);
    } else if (r.type === 'catalog') {
      out.innerHTML = `<div class="card"><h2>Arkivpost fundet</h2>
        <div class="list-item">${swatchHtml(r.entry.color_hex)}<div class="grow"><div class="t">${esc(r.entry.brand)} ${esc(r.entry.material)} ${esc(r.entry.color_name)}</div><div class="s">${esc(r.entry.model || '')}</div></div></div>
        <div class="row-inline"><button class="primary" id="scan-create">Tilføj som ny rulle</button></div></div>`;
      $('#scan-create').onclick = () => openSpoolForm({ brand: r.entry.brand, material: r.entry.material, color_name: r.entry.color_name, color_hex: r.entry.color_hex, barcode: r.entry.barcode });
    } else {
      out.innerHTML = `<div class="card"><h2>Ikke genkendt</h2><p class="muted">Koden ${esc(code)} matcher ingen rulle eller arkivpost.</p>
        <div class="row-inline"><button class="primary" id="scan-new">Opret ny rulle med koden</button></div></div>`;
      $('#scan-new').onclick = () => openSpoolForm({ barcode: code });
    }
  } catch (err) {
    out.innerHTML = `<div class="err">${esc(err.message)}</div>`;
  }
}

function vScanner() {
  main.innerHTML = '';
  main.appendChild(TPL('scanner'));
  $('#scan-start').onclick = startScanner;
  $('#scan-stop').onclick = () => { stopScanner(); $('#scan-overlay').textContent = 'Stoppet'; };
  $('#scan-manual').onsubmit = e => {
    e.preventDefault();
    const code = $('#scan-manual-code').value.trim();
    if (code) handleCode(code);
  };
}

// ----------------------------------------------------------------- settings

async function vSettings() {
  main.innerHTML = '';
  main.appendChild(TPL('settings'));

  const sess = state.session;
  const pkList = $('#pk-list');
  const renderPk = () => {
    const list = sess.passkeys || [];
    pkList.innerHTML = list.length
      ? list.map(p => `<div class="list-item"><div class="grow"><div class="t">App-pass</div><div class="s">tilføjet ${esc((p.createdAt || '').slice(0, 10))}${p.transports?.length ? ' · ' + esc(p.transports.join(', ')) : ''}</div></div>
          <button class="danger" data-del-pk="${esc(p.id)}">Fjern</button></div>`).join('')
      : '<p class="empty-note">Ingen app-pass tilføjet endnu</p>';
    pkList.querySelectorAll('[data-del-pk]').forEach(b => (b.onclick = async () => {
      if (!confirm('Fjern denne app-pass?')) return;
      await api('/api/passkey/' + encodeURIComponent(b.dataset.delPk), { method: 'DELETE' }).catch(e => flash(e.message));
      sess.passkeys = (await api('/api/session')).passkeys;
      renderPk();
    }));
  };
  renderPk();

  $('#pk-add').onclick = async () => {
    try {
      const { options, challenge } = await api('/api/passkey/options', { method: 'POST', body: {} });
      const cred = await navigator.credentials.create({ publicKey: options });
      await api('/api/passkey/register', { method: 'POST', body: { response: serializeAttestation(cred), challenge } });
      flash('App-pass tilføjet');
      state.session = await api('/api/session');
      renderPk();
    } catch (err) { flash('App-pass: ' + err.message); }
  };

  $('#btn-logout').onclick = async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    location.reload();
  };

  // bambu
  const refreshBambu = async () => {
    const b = await api('/api/bambu/status');
    $('#bambu-status').textContent = b.configured
      ? `Konfigureret: ${b.host}${b.hasAccessCode ? ' (med access code)' : ' (ingen access code)'}`
      : 'Ikke konfigureret endnu – sæt BAMBU_HOST i panelet.';
  };
  refreshBambu();
  $('#bambu-test').onclick = async () => {
    $('#bambu-out').innerHTML = '<p class="muted small">Tester…</p>';
    try {
      const r = await api('/api/bambu/test', { method: 'POST' });
      $('#bambu-out').innerHTML = r.ok
        ? `<p class="small">✅ Printer svarer. Model: ${esc(r.device?.name || r.device?.local_name || '?')}</p>`
        : `<div class="err">${esc(r.error)}</div>`;
    } catch (e) { $('#bambu-out').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  };
  $('#bambu-history').onclick = async () => {
    $('#bambu-out').innerHTML = '<p class="muted small">Henter historik…</p>';
    try {
      const r = await api('/api/bambu/history?limit=15');
      if (!r.ok) return $('#bambu-out').innerHTML = `<div class="err">${esc(r.error)}</div>`;
      $('#bambu-out').innerHTML = '<div>' + r.history.map(h =>
        `<div class="usage-row"><span>${esc(h.name || '(navn ukendt)')}<br><span class="muted small">${esc(h.start_time || '')}</span></span>
         <span class="g">${esc(h.material || '')}${h.color ? ' ' + esc(h.color) : ''}</span></div>`).join('') || '<p class="empty-note">Ingen prints endnu</p></div>';
    } catch (e) { $('#bambu-out').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  };

  $('#btn-import').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    if (!confirm('Import erstatter AL data (ruller og forbrug). Fortsæt?')) { e.target.value = ''; return; }
    try {
      const data = JSON.parse(await f.text());
      await api('/api/import', { method: 'POST', body: data });
      $('#import-out').textContent = `Importeret: ${data.spools.length} ruller`;
      flash('Importeret');
      await loadMeta();
      vSettings();
    } catch (err) { $('#import-out').textContent = 'Fejl: ' + err.message; }
  };

  try {
    const m = await api('/api/meta');
    $('#meta-out').textContent = `${m.app} v${m.version} · ${m.origin}`;
  } catch {}
}

// -------------------------------------------------------------------- PWA

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

// -------------------------------------------------------------------- boot

async function boot() {
  try {
    state.session = await api('/api/session');
    if (state.session.ok) {
      if (!state.session.verified) {
        // a passkey is enrolled but this session isn't verified yet – go to login
        showLogin();
        return;
      }
      await loadMeta();
      go('dashboard');
      return;
    }
  } catch {}
  showLogin();
}

boot();
