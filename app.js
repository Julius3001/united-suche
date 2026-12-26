'use strict';
/* UNITED – Obsidian-Vault aus Dropbox durchsuchen. Schreibt ausschliesslich neue Dateien nach <Vault>/_inbox. */
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DEFAULT_ROOT = '/0001_Obsidian/UNITED';
const SKIP = /^_tag-audit\//i; // Sicherungskopien, wären sonst doppelt in der Suche

// Kleinschreibung ohne Akzente, gleiche Länge wie das Original (für die Fundstellen)
const fold = s => s.toLowerCase().replace(/[\u00c0-\u024f\u0370-\u03ff\u1f00-\u1fff]/g, c => c === 'ς' ? 'σ' : c.normalize('NFD')[0]);
const nfc = s => s.normalize('NFC');

/* ---------- Speicher ---------- */
let db;
const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
function openDB() {
  const r = indexedDB.open('united-suche', 2);
  r.onblocked = () => status('Schliess andere Fenster mit dieser App, damit sie sich aktualisieren kann.');
  r.onupgradeneeded = e => {
    r.result.createObjectStore('thumbs', { keyPath: 'key' });
    if (e.oldVersion) return;
    r.result.createObjectStore('notes', { keyPath: 'key' });
    r.result.createObjectStore('files', { keyPath: 'key' });
    r.result.createObjectStore('outbox', { keyPath: 'id' });
    r.result.createObjectStore('meta');
  };
  return req(r);
}
function tx(stores, fn) {
  return new Promise((ok, no) => {
    const t = db.transaction(stores, 'readwrite');
    t.oncomplete = () => ok(); t.onerror = t.onabort = () => no(t.error);
    fn(...stores.map(s => t.objectStore(s)));
  });
}
const all = s => req(db.transaction(s).objectStore(s).getAll());
const getMeta = k => req(db.transaction('meta').objectStore('meta').get(k));
const setMeta = (k, v) => tx(['meta'], m => v === undefined ? m.delete(k) : m.put(v, k));

/* ---------- Dropbox ---------- */
let auth = null;      // { appKey, root, refresh, access, exp }
let pending = null;   // laufende Anmeldung { appKey, root, verifier }
class ApiError extends Error { constructor(m, code) { super(m); this.code = code; } }
const API = 'https://api.dropboxapi.com/2/', CONTENT = 'https://content.dropboxapi.com/2/';
const headerJSON = o => JSON.stringify(o).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function tokenCall(params) {
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams(params) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(j.error_description || j.error || 'HTTP ' + r.status, r.status >= 500 || r.status === 429 ? 'server' : 'auth');
  return j;
}
let refreshing = null;
function access(force) {
  if (!force && auth.access && Date.now() < auth.exp - 60000) return auth.access;
  return refreshing ||= (async () => {
    const j = await tokenCall({ grant_type: 'refresh_token', refresh_token: auth.refresh, client_id: auth.appKey });
    auth.access = j.access_token; auth.exp = Date.now() + j.expires_in * 1000;
    await setMeta('auth', auth);
    return auth.access;
  })().finally(() => { refreshing = null; });
}
async function call(url, make) {
  for (let n = 0, renewed = false; ; n++) {
    const token = await access();
    const o = make();
    const r = await fetch(url, { method: 'POST', ...o, headers: { ...o.headers, Authorization: 'Bearer ' + token } });
    if (r.ok) return r;
    const body = await r.text();
    if (r.status === 401) {
      if (body.includes('missing_scope')) throw new ApiError('Der Dropbox-App fehlen Berechtigungen. Setze sie im Tab «Permissions», speichere und melde dich hier neu an.', 'scope');
      if (!renewed) { renewed = true; await access(true); continue; }
      throw new ApiError('Die Anmeldung ist abgelaufen.', 'auth');
    }
    if ((r.status === 429 || r.status >= 500) && n < 6) {
      await sleep(1000 * (Number(r.headers.get('Retry-After')) || Math.min(2 ** n, 30))); continue;
    }
    throw new ApiError(body.slice(0, 300), r.status === 409 ? 'conflict' : 'http');
  }
}
const rpc = async (ep, arg) => (await call(API + ep, () => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(arg) }))).json();
const content = (ep, arg, body) => call(CONTENT + ep, () => ({
  headers: { 'Dropbox-API-Arg': headerJSON(arg), ...(body === undefined ? {} : { 'Content-Type': 'application/octet-stream' }) }, body
}));

/* ---------- Notizen im Arbeitsspeicher ---------- */
const notes = new Map(), files = new Map();
let byName = new Map(), fileByName = new Map(), indexDirty = true;

function parseFront(text) {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? { front: m[1], body: text.slice(m[0].length) } : { front: '', body: text };
}
const cleanTag = t => nfc(t.trim().replace(/^["']|["']$/g, '').replace(/^#/, '').replace(/\/+$/, ''));
function frontTags(front) {
  const lines = front.split(/\r?\n/), i = lines.findIndex(l => /^tags?\s*:/i.test(l));
  if (i < 0) return [];
  const v = lines[i].replace(/^tags?\s*:/i, '').trim();
  if (v) return v.replace(/^\[|\]$/g, '').split(/,|\s+(?=#)/).map(cleanTag).filter(Boolean);
  const out = [];
  for (let k = i + 1; k < lines.length && /^\s*-\s+|^\s*$/.test(lines[k]); k++) out.push(cleanTag(lines[k].replace(/^\s*-\s+/, '')));
  return out.filter(Boolean);
}
function prepare(n) {
  const p = parseFront(n.text || '');
  n.front = p.front; n.body = nfc(p.body);
  const t = new Set(frontTags(p.front));
  for (const m of n.body.replace(/```[\s\S]*?```|`[^`\n]*`/g, ' ').matchAll(/(?:^|[\s(])#([\p{L}\p{N}_/-]*[\p{L}_][\p{L}\p{N}_/-]*)/gu)) t.add(cleanTag(m[1]));
  n.tags = [...t].filter(x => /[^\d\/_-]/.test(x)); // wie Obsidian: reine Zahlen sind keine Tags
  n.fTitle = fold(n.title); n.fTags = n.tags.map(fold); n.fBody = fold(n.body); n.fRel = fold(n.rel);
  return n;
}
const stored = n => ({ key: n.key, path: n.path, rel: n.rel, title: n.title, mod: n.mod, rev: n.rev, textRev: n.textRev, text: n.text });
function reindex() {
  if (!indexDirty) return;
  indexDirty = false; byName = new Map(); fileByName = new Map();
  const add = (m, k, v) => { if (!m.has(k)) m.set(k, v); };
  for (const n of notes.values()) { add(byName, fold(n.title), n); add(byName, fold(n.rel.replace(/\.md$/i, '')), n); }
  for (const f of files.values()) { add(fileByName, fold(f.name), f); add(fileByName, fold(f.rel), f); }
}
const findNote = t => { reindex(); const k = fold(nfc(t).replace(/^\/|\.md$/gi, '')); return byName.get(k) || byName.get(k.split('/').pop()); };
const findFile = t => { reindex(); const k = fold(nfc(t).replace(/^(\.{0,2}\/)+/, '')); return fileByName.get(k) || fileByName.get(k.split('/').pop()); };

/* ---------- Abgleich ---------- */
let syncing = false, syncError = '';
function status(t) { $('sync').hidden = !t; $('sync').textContent = t || ''; }

async function takeEntries(entries, seen) {
  const dn = [], df = [], pn = [], pf = [], root = auth.rootReal.length + 1;
  for (const e of entries) {
    const key = e.path_lower;
    if (e['.tag'] === 'deleted') {
      for (const [m, d] of [[notes, dn], [files, df]]) for (const k of m.keys()) if (k === key || k.startsWith(key + '/')) d.push(k);
      dn.concat(df).forEach(k => { notes.delete(k); files.delete(k); });
      continue;
    }
    if (e['.tag'] !== 'file') continue;
    const rel = nfc(e.path_display.slice(root));
    if (SKIP.test(rel) || rel.split('/').some(p => p.startsWith('.'))) continue;
    seen?.add(key);
    if (/\.md$/i.test(e.name)) {
      const old = notes.get(key);
      const n = prepare({ key, path: e.path_display, rel, title: nfc(e.name.replace(/\.md$/i, '')), mod: e.client_modified, rev: e.rev, textRev: old?.textRev, text: old?.text || '' });
      notes.set(key, n); pn.push(stored(n));
    } else {
      const f = { key, path: e.path_display, rel, name: nfc(e.name), size: e.size };
      files.set(key, f); pf.push(f);
    }
  }
  indexDirty = true;
  await tx(['notes', 'files'], (N, F) => {
    dn.forEach(k => N.delete(k)); df.forEach(k => F.delete(k));
    pn.forEach(n => N.put(n)); pf.forEach(f => F.put(f));
  });
}

async function listChanges() {
  let cursor = await getMeta('cursor'), seen = null, res;
  if (!cursor) {
    const m = await rpc('files/get_metadata', { path: auth.root }).catch(e => {
      throw e.code === 'conflict' ? new ApiError('Der Ordner ' + auth.root + ' wurde in deiner Dropbox nicht gefunden. Passe den Pfad unten an.', 'path') : e;
    });
    auth.rootReal = m.path_display || auth.root; await setMeta('auth', auth);
    seen = new Set();
    res = await rpc('files/list_folder', { path: auth.root, recursive: true, limit: 1000 });
  }
  for (;;) {
    if (!res) {
      try { res = await rpc('files/list_folder/continue', { cursor }); }
      catch (e) {
        if (e.code === 'conflict' && e.message.includes('reset')) { await setMeta('cursor', undefined); return listChanges(); }
        throw e;
      }
    }
    await takeEntries(res.entries, seen);
    cursor = res.cursor;
    // Beim ersten Durchgang den Cursor erst am Ende merken, damit nichts Gelöschtes stehen bleibt
    if (!seen) await setMeta('cursor', cursor);
    if (!res.has_more) break;
    status(`Dateiliste laden: ${notes.size} Notizen, ${files.size} andere Dateien`);
    res = null;
  }
  if (seen) {
    const gone = [...notes.keys(), ...files.keys()].filter(k => !seen.has(k));
    gone.forEach(k => { notes.delete(k); files.delete(k); });
    await tx(['notes', 'files', 'meta'], (N, F, M) => { gone.forEach(k => { N.delete(k); F.delete(k); }); M.put(cursor, 'cursor'); });
  }
}

async function loadTexts() {
  const todo = [...notes.values()].filter(n => n.textRev !== n.rev).sort((a, b) => a.mod < b.mod ? 1 : -1);
  const total = todo.length; let done = 0, failed = 0, stop = null, buf = [];
  const flush = async () => { const b = buf; buf = []; if (b.length) await tx(['notes'], N => b.forEach(n => N.put(stored(n)))); };
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (todo.length && !stop) {
      const n = todo.shift();
      try {
        const r = await content('files/download', { path: n.key });
        n.text = await r.text(); n.textRev = n.rev; prepare(n); buf.push(n);
        if (buf.length >= 40) await flush();
      } catch (e) {
        if (e.code === 'conflict') failed++; else stop ||= e;
      }
      done++;
      if (total > 5 && done % 5 === 0) status(`Notizen laden: ${done} von ${total}. App bitte offen lassen.`);
    }
  }));
  await flush();
  if (stop) throw stop;
  return failed;
}

async function sendOutbox() {
  const list = await all('outbox');
  for (const o of list) {
    await content('files/upload', { path: `${auth.root}/_inbox/${o.name}.md`, mode: 'add', autorename: true, mute: true }, new Blob([o.text]));
    await tx(['outbox'], s => s.delete(o.id));
  }
  return list.length;
}

async function sync() {
  if (syncing || !auth) return;
  syncing = true; syncError = ''; let lock;
  try {
    status('Abgleich mit Dropbox');
    lock = await navigator.wakeLock?.request('screen').catch(() => null);
    await listChanges();
    if (await sendOutbox()) await listChanges();
    const failed = await loadTexts();
    await setMeta('last', Date.now());
    if (failed) syncError = `${failed} Notizen konnten nicht geladen werden. Der nächste Abgleich versucht es erneut.`;
  } catch (e) {
    if (e instanceof TypeError) syncError = 'Keine Verbindung zu Dropbox. Die geladenen Notizen bleiben durchsuchbar.';
    else if (e.name === 'QuotaExceededError') syncError = 'Der Speicher auf diesem Gerät reicht nicht aus.';
    else if (e.code === 'auth') syncError = 'Dropbox hat die Anmeldung abgelehnt. Melde dich unten ab und neu an.';
    else syncError = e.message;
  } finally {
    lock?.release?.().catch(() => {});
    syncing = false; status('');
    refreshViews();
    if (syncError && notes.size === 0) location.hash = '#/settings';
  }
}

/* ---------- Suche ---------- */
let folder = '', limit = 50;
function parseQuery(q) {
  const terms = [], tags = [];
  for (const m of nfc(q).matchAll(/(?:tag:|#)(\S+)|"([^"]+)"?|(\S+)/gi)) {
    if (m[1]) tags.push(fold(cleanTag(m[1]))); else { const t = fold(m[2] || m[3]).trim(); if (t) terms.push(t); }
  }
  return { terms, tags };
}
const hasTag = (n, t) => n.fTags.some(x => x === t || x.startsWith(t + '/'));
function search(q) {
  const { terms, tags } = parseQuery(q), out = [];
  for (const n of notes.values()) {
    if (folder && !n.rel.startsWith(folder + '/')) continue;
    if (!tags.every(t => hasTag(n, t))) continue;
    let score = 0, ok = true;
    for (const t of terms) {
      let s = 0;
      if (n.fTitle.includes(t)) s += n.fTitle === t ? 200 : n.fTitle.startsWith(t) ? 80 : 50;
      if (n.fTags.some(x => x.includes(t))) s += 25;
      for (let i = n.fBody.indexOf(t), c = 0; i >= 0 && c < 10; i = n.fBody.indexOf(t, i + t.length), c++) s += 2;
      if (!s && n.fRel.includes(t)) s = 1;
      if (!s) { ok = false; break; }
      score += s;
    }
    if (ok) out.push([score, n]);
  }
  out.sort((a, b) => b[0] - a[0] || (a[1].mod < b[1].mod ? 1 : -1));
  return { hits: out.map(x => x[1]), terms };
}
function highlight(text, terms) {
  const f = fold(text), r = [];
  for (const t of terms) for (let i = f.indexOf(t); i >= 0; i = f.indexOf(t, i + t.length)) r.push([i, i + t.length]);
  r.sort((a, b) => a[0] - b[0]);
  let out = '', p = 0;
  for (const [a, b] of r) { if (b <= p) continue; const s = Math.max(a, p); out += esc(text.slice(p, s)) + '<mark>' + esc(text.slice(s, b)) + '</mark>'; p = b; }
  return out + esc(text.slice(p));
}
function snippet(n, terms) {
  let at = -1;
  for (const t of terms) { at = n.fBody.indexOf(t); if (at >= 0) break; }
  if (at < 0 || !terms.length) { // nichts zum Hervorheben: Text ohne eingebettete Dateinamen
    const t = n.body.slice(0, 1500).replace(/!\[\[[^\]]*\]\]|!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/!?\[\[([^\]|]*\|)?|\]\]|\[!\w+\]|==|[*_`>#|]+/g, ' ').replace(/\s+/g, ' ').trim();
    return esc(t.slice(0, 160));
  }
  const s = Math.max(0, at - 50);
  const raw = n.body.slice(s, s + 170).replace(/!?\[\[([^\]|]*\|)?|\]\]|\[!\w+\]|==|[*_`>#|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return raw ? (s ? '… ' : '') + highlight(raw, terms) : '';
}
const day = d => d ? new Date(d).toLocaleDateString('de-CH', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
const ymd = d => d ? new Date(d).toLocaleDateString('de-CH', { year: '2-digit', month: '2-digit', day: '2-digit' }).split('.').reverse().join('') : '';
const noteHref = n => '#/note/' + encodeURIComponent(n.key);
function hitHTML(n, terms) {
  const dir = n.rel.split('/').slice(0, -1).join('/');
  const em = embeds(n), pic = em.find(f => THUMB.test(f.name) || /\.pdf$/i.test(f.name));
  const count = em.length > 1 ? ` · ${em.length} ${em.every(f => IMG.test(f.name)) ? 'Bilder' : 'Dateien'}` : '';
  return `<a class="hit" href="${noteHref(n)}"><time>${ymd(n.mod)}</time>${pic ? `<i class="thumb" data-thumb="${esc(pic.key)}"></i>` : ''}<b>${highlight(n.title, terms)}</b><span>${snippet(n, terms)}</span><small>${esc(dir || 'Oberste Ebene')}${count}</small></a>`;
}
function renderSearch() {
  const tops = [...new Set([...notes.values()].filter(n => n.rel.includes('/')).map(n => n.rel.split('/')[0]))].sort();
  if (folder && !tops.includes(folder)) folder = '';
  $('folders').innerHTML = ['', ...tops].map(f => `<button class="chip" data-f="${esc(f)}" aria-pressed="${f === folder}">${esc(f || 'Alle')}</button>`).join('');
  const q = $('q').value, { hits, terms } = search(q);
  $('count').textContent = !notes.size ? 'Noch keine Notizen geladen.'
    : q.trim() || folder ? `${hits.length} ${hits.length === 1 ? 'Notiz' : 'Notizen'}` : `${notes.size} Notizen, zuletzt geändert`;
  $('results').innerHTML = hits.slice(0, limit).map(n => hitHTML(n, terms)).join('');
  $('more').hidden = hits.length <= limit;
  watchThumbs($('results'));
}

/* ---------- Vorschaubilder ---------- */
const THUMB = /\.(jpe?g|png|tiff?|gif|webp|bmp)$/i;  // Formate, die Dropbox verkleinert
const PDF_MAX = 6e6;                                  // grössere PDFs nicht nur für eine Vorschau laden
let pdfThumbs = true;
const thumbURL = new Map(), thumbNone = new Set();
function embeds(n) {
  const out = [];
  for (const m of n.body.matchAll(/!\[\[([^\]|#\n]+)|!\[[^\]\n]*\]\(([^)\s]+)/g)) {
    const f = findFile(m[1] ? m[1].trim() : safeDecode(m[2])); if (f) out.push(f);
    if (out.length > 99) break;
  }
  return out;
}
async function pruneThumbs() {
  try { if (await req(db.transaction('thumbs').objectStore('thumbs').count()) > 4000) await tx(['thumbs'], s => s.clear()); } catch {}
}
const thumbQueue = { img: new Set(), pdf: new Set() }; let imgTimer, pdfBusy = 0;
const shownThumbs = key => [...document.querySelectorAll('[data-thumb]')].filter(e => e.dataset.thumb === key);
function paintThumb(key) { const u = thumbURL.get(key); if (u) shownThumbs(key).forEach(e => { e.style.backgroundImage = `url("${u}")`; }); }
async function keepThumb(f, buf) {
  thumbURL.set(f.key, URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' }))); paintThumb(f.key);
  if (thumbURL.size > 500) { const [k, u] = thumbURL.entries().next().value; if (!shownThumbs(k).length) { URL.revokeObjectURL(u); thumbURL.delete(k); } }
  await tx(['thumbs'], s => s.put({ key: f.key, size: f.size, buf })).catch(() => {});
}
const thumbSeen = new IntersectionObserver(es => es.forEach(async e => {
  if (!e.isIntersecting) { if (e.target.isConnected) thumbQueue.pdf.delete(e.target.dataset.thumb); return; }
  const key = e.target.dataset.thumb, f = files.get(key);
  if (thumbURL.has(key)) return paintThumb(key);
  if (!f || thumbNone.has(key)) return;
  const hit = await req(db.transaction('thumbs').objectStore('thumbs').get(key)).catch(() => null);
  if (hit && hit.size === f.size) { if (!thumbURL.has(key)) thumbURL.set(key, URL.createObjectURL(new Blob([hit.buf], { type: 'image/jpeg' }))); return paintThumb(key); }
  if (!auth) return;
  if (THUMB.test(f.name)) { if (f.size < 19e6) { thumbQueue.img.add(key); clearTimeout(imgTimer); imgTimer = setTimeout(imgThumbs, 120); } }
  else if (pdfThumbs && f.size < PDF_MAX) { thumbQueue.pdf.add(key); setTimeout(pdfThumb, 400); } // kurz warten, falls nur vorbeigescrollt
}), { rootMargin: '150px' });
function watchThumbs(el) { thumbSeen.disconnect(); thumbQueue.pdf.clear(); el.querySelectorAll('[data-thumb]').forEach(x => { paintThumb(x.dataset.thumb); thumbSeen.observe(x); }); }
async function imgThumbs() {
  const keys = [...thumbQueue.img].slice(0, 25); keys.forEach(k => thumbQueue.img.delete(k));
  if (!keys.length) return;
  if (thumbQueue.img.size) setTimeout(imgThumbs, 50);
  try {
    const r = await (await call(CONTENT + 'files/get_thumbnail_batch', () => ({ headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries: keys.map(path => ({ path, format: 'jpeg', size: 'w256h256', mode: 'fitone_bestfit' })) }) }))).json();
    r.entries.forEach((x, i) => {
      if (x['.tag'] === 'success' && files.has(keys[i])) keepThumb(files.get(keys[i]), Uint8Array.from(atob(x.thumbnail), c => c.charCodeAt(0)).buffer);
      else thumbNone.add(keys[i]);
    });
  } catch {} // ohne Netz bleibt das Feld leer
}
async function pdfThumb() {
  if (pdfBusy >= 2) return;
  const key = thumbQueue.pdf.values().next().value; if (!key) return;
  thumbQueue.pdf.delete(key); pdfBusy++;
  try {
    const f = files.get(key), lib = await loadPdf();
    const doc = await lib.getDocument({ data: await (await content('files/download', { path: key })).arrayBuffer(), isEvalSupported: false }).promise;
    try {
      const pg = await doc.getPage(1), v1 = pg.getViewport({ scale: 1 }), vp = pg.getViewport({ scale: 256 / Math.min(v1.width, v1.height) });
      const c = document.createElement('canvas'); c.width = Math.min(vp.width, 600); c.height = Math.min(vp.height, 600);
      await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      const b = await new Promise(ok => c.toBlob(ok, 'image/jpeg', .75)); c.width = 0;
      await keepThumb(f, await b.arrayBuffer());
    } finally { doc.destroy(); }
  } catch (e) { if (!(e instanceof TypeError)) thumbNone.add(key); }
  finally { pdfBusy--; pdfThumb(); }
}

/* ---------- Grossansicht ---------- */
let viewer = null;
function openViewer(f, small, load) { // load liefert { url, blob }
  const el = document.createElement('div'); el.id = 'viewer'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', f.name);
  el.innerHTML = `<header><button class="v-x">Schliessen</button><button class="v-share" disabled>Teilen</button></header><div class="v-stage"><img alt="${esc(f.name)}" draggable="false"></div><p role="status">Original wird geladen (${mb(f.size)})</p>`;
  const stage = el.querySelector('.v-stage'), img = el.querySelector('img'), note = el.querySelector('p'), share = el.querySelector('.v-share');
  if (small) img.src = small;
  let s = 1, x = 0, y = 0, tap = 0; const pts = new Map();
  const put = () => {
    s = Math.min(12, Math.max(1, s));
    const mx = Math.max(0, (img.offsetWidth * s - stage.clientWidth) / 2), my = Math.max(0, (img.offsetHeight * s - stage.clientHeight) / 2);
    x = Math.min(mx, Math.max(-mx, x)); y = Math.min(my, Math.max(-my, y));
    img.style.transform = `translate(${x}px,${y}px) scale(${s})`;
  };
  const zoom = (to, cx, cy) => { const r = stage.getBoundingClientRect(), px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2, k = Math.min(12, Math.max(1, to)) / s; x = px - (px - x) * k; y = py - (py - y) * k; s *= k; put(); };
  stage.onpointerdown = e => { stage.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 1) { const now = Date.now(); if (now - tap < 300) { zoom(s > 1.1 ? 1 : 3, e.clientX, e.clientY); tap = 0; } else tap = now; } else tap = 0; };
  stage.onpointermove = e => {
    const old = pts.get(e.pointerId); if (!old) return;
    const other = [...pts].find(([id]) => id !== e.pointerId)?.[1], now = [e.clientX, e.clientY];
    if (Math.hypot(now[0] - old[0], now[1] - old[1]) > 6) tap = 0;
    if (other) { const d = p => Math.hypot(p[0] - other[0], p[1] - other[1]) || 1; x += (now[0] - old[0]) / 2; y += (now[1] - old[1]) / 2; zoom(s * d(now) / d(old), (now[0] + other[0]) / 2, (now[1] + other[1]) / 2); }
    else { x += now[0] - old[0]; y += now[1] - old[1]; put(); }
    pts.set(e.pointerId, now);
  };
  stage.onpointerup = stage.onpointercancel = e => pts.delete(e.pointerId);
  stage.onwheel = e => { e.preventDefault(); zoom(s * Math.exp(-e.deltaY / 300), e.clientX, e.clientY); };
  el.querySelector('.v-x').onclick = () => history.back();
  const from = document.activeElement; let gone = false, url;
  viewer = { close() { gone = true; if (url) URL.revokeObjectURL(url); el.remove(); viewer = null; document.body.classList.remove('locked'); from?.focus?.({ preventScroll: true }); } };
  document.body.append(el); document.body.classList.add('locked'); history.pushState({ viewer: 1 }, ''); el.querySelector('.v-x').focus();
  const get = async () => {
    try {
      const r = await load(); if (gone) return;
      url = URL.createObjectURL(r.view); const big = new Image(); big.src = url; await big.decode().catch(() => { throw new Error('Format'); });
      if (gone) return; img.src = url; note.hidden = true;
      share.disabled = false; share.onclick = () => shareFile(r.file, f.name);
    } catch (e) {
      if (gone) return;
      note.innerHTML = `${e instanceof TypeError ? 'Keine Verbindung zu Dropbox.' : 'Das Original lässt sich hier nicht anzeigen.'} <button>Erneut laden</button>`;
      note.querySelector('button').onclick = () => { note.textContent = 'Original wird geladen'; get(); };
    }
  };
  get();
}
addEventListener('popstate', () => viewer?.close());
const MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime' };
const typed = (b, name) => new Blob([b], { type: MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream' });
const original = async f => typed(await (await content('files/download', { path: f.key })).blob(), f.name);
async function shareFile(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }).catch(() => {}); return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

/* ---------- Tags ---------- */
let tagRoot = null;   // wird nach jedem Abgleich neu gezählt
function countTags() {
  const root = { kids: new Map() };
  for (const n of notes.values()) {
    const seen = new Set();
    for (const t of n.tags) {
      let node = root, path = '';
      for (const part of t.split('/').filter(Boolean)) {
        path += (path ? '/' : '') + part; const k = fold(part);
        if (!node.kids.has(k)) node.kids.set(k, { name: part, path, n: 0, kids: new Map() });
        node = node.kids.get(k);
        if (!seen.has(node)) { seen.add(node); node.n++; }
      }
    }
  }
  return root;
}
const tagLink = (k, html) => `<a href="#/search?q=${encodeURIComponent('#' + k.path)}">${html}</a><i>${k.n}</i>`;
function renderTags() {
  tagRoot ||= countTags();
  const words = fold(nfc($('tq').value)).replace(/#/g, ' ').split(/\s+/).filter(Boolean), flat = [];
  (function walk(node) { for (const k of node.kids.values()) { flat.push(k); walk(k); } })(tagRoot);
  $('tagtree').classList.toggle('flat', !!words.length);
  if (words.length) {
    // Treffer im letzten Glied zuerst, dann nach Häufigkeit
    const hits = flat.map(k => [k, fold(k.path), fold(k.name)]).filter(([, p]) => words.every(w => p.includes(w)))
      .sort((a, b) => words.some(w => b[2].includes(w)) - words.some(w => a[2].includes(w)) || b[0].n - a[0].n);
    $('tcount').textContent = `${hits.length} ${hits.length === 1 ? 'Tag' : 'Tags'}${hits.length > 200 ? ', die ersten 200' : ''}`;
    $('tagtree').innerHTML = hits.slice(0, 200).map(([k]) => `<div class="leaf">${tagLink(k, highlight(k.path, words))}</div>`).join('');
    return;
  }
  $('tcount').textContent = flat.length ? `${flat.length} Tags` : 'Noch keine Tags geladen.';
  const draw = node => [...node.kids.values()].sort((a, b) => a.name.localeCompare(b.name, 'de')).map(k =>
    k.kids.size ? `<details><summary>${tagLink(k, esc(k.name))}</summary>${draw(k)}</details>` : `<div class="leaf">${tagLink(k, esc(k.name))}</div>`).join('');
  $('tagtree').innerHTML = draw(tagRoot);
}

/* ---------- Notiz anzeigen ---------- */
const IMG = /\.(jpe?g|png|gif|webp|heic|svg|bmp|tiff?)$/i;
function embed(target, label) {
  const f = findFile(target);
  if (f) return `<span class="file" data-file="${esc(f.key)}"><span class="cap">${esc(label || f.name)}</span></span>`;
  const n = findNote(target.split('#')[0]);
  if (n) return `<a href="${noteHref(n)}">${esc(label || n.title)}</a>`;
  return `<span class="missing">${esc(target)} (nicht gefunden)</span>`;
}
const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
marked.use({
  gfm: true, breaks: true,
  extensions: [
    { name: 'wiki', level: 'inline', start: s => s.match(/!?\[\[/)?.index,
      tokenizer(s) { const m = /^(!?)\[\[([^\]\n]+?)\]\]/.exec(s); if (m) return { type: 'wiki', raw: m[0], bang: m[1], inner: m[2] }; },
      renderer(t) {
        const [target, ...rest] = t.inner.split('|'), tgt = target.replace(/\\$/, '').trim(), label = rest.join('|').trim();
        if (t.bang) return embed(tgt.split('#')[0], /^\d+(x\d+)?$/.test(label) ? '' : label);
        const n = findNote(tgt.split('#')[0]);
        if (n) return `<a href="${noteHref(n)}">${esc(label || tgt)}</a>`;
        return findFile(tgt.split('#')[0]) ? embed(tgt.split('#')[0], label) : `<span class="missing">${esc(label || tgt)}</span>`;
      } },
    { name: 'hl', level: 'inline', start: s => s.indexOf('=='),
      tokenizer(s) { const m = /^==([^=\n]+)==/.exec(s); if (m) return { type: 'hl', raw: m[0], tokens: this.lexer.inlineTokens(m[1]) }; },
      renderer(t) { return '<mark>' + this.parser.parseInline(t.tokens) + '</mark>'; } }
  ],
  renderer: {
    image(t) {
      if (/^https?:/i.test(t.href)) return `<a href="${esc(t.href)}">${esc(t.text || 'Externes Bild')}</a>`;
      return embed(safeDecode(t.href), t.text);
    },
    link(t) {
      const inner = this.parser.parseInline(t.tokens);
      if (/^(https?:|mailto:|tel:|obsidian:)/i.test(t.href)) return `<a href="${esc(t.href)}">${inner}</a>`;
      const n = findNote(safeDecode(t.href).split('#')[0].replace(/^(\.{0,2}\/)+/, ''));
      return n ? `<a href="${noteHref(n)}">${inner}</a>` : `<span class="missing">${inner}</span>`;
    }
  }
});
let urls = [];
function renderNote(key) {
  urls.forEach(URL.revokeObjectURL); urls = [];
  const n = notes.get(key), el = $('note');
  if (!n) { el.innerHTML = '<button class="back">Zurück</button><p>Diese Notiz ist nicht mehr vorhanden.</p>'; return; }
  const md = n.body.replace(/%%[\s\S]*?%%/g, '').replace(/^(\s*>\s*)\[!([\w-]+)\][+-]?[ \t]*(.*)$/gm, (_, a, k, t) => `${a}**${t || k}**`);
  const html = DOMPurify.sanitize(marked.parse(md), { FORBID_TAGS: ['style', 'form', 'iframe', 'object', 'embed'], FORBID_ATTR: ['style', 'id', 'name'], ADD_URI_SAFE_ATTR: ['type', 'align', 'start', 'colspan', 'rowspan'], ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|tel:|obsidian:|#)/i });
  const link = '[[' + n.fTitle, linkRel = '[[' + n.fRel.replace(/\.md$/, '');
  const ends = [']', '|', '#'];
  const back = [...notes.values()].filter(x => x !== n && [link, linkRel].some(l => ends.some(c => x.fBody.includes(l + c))));
  const props = n.front.split(/\r?\n/).filter((l, i, a) => { // Tags stehen schon als Schaltflächen oben
    const top = a.slice(0, i + 1).reverse().find(x => /^\S/.test(x) && !/^-/.test(x)) || '';
    return l.trim() && !/^tags?\s*:/i.test(top);
  }).join('\n');
  el.innerHTML = `<button class="back">Zurück</button><h1>${esc(n.title)}</h1>
    <p class="meta">${esc(n.rel)}<br>Geändert ${day(n.mod)}</p>
    ${n.tags.length ? `<div class="chips wrap">${n.tags.map(t => `<a class="chip" href="#/search?q=${encodeURIComponent('#' + t)}">${esc(t)}</a>`).join('')}</div>` : ''}
    ${props ? `<div class="props">${esc(props)}</div>` : ''}
    <div class="body">${n.textRev ? html : '<p class="meta">Der Text wird beim nächsten Abgleich geladen.</p>'}</div>
    ${back.length ? `<h2>Verweise auf diese Notiz (${back.length})</h2>` + back.slice(0, 100).map(x => `<a class="hit" href="${noteHref(x)}"><time>${ymd(x.mod)}</time><b>${esc(x.title)}</b></a>`).join('') : ''}`;
  el.querySelectorAll('.body a[href^="http"]').forEach(a => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
  el.querySelectorAll('.body input').forEach(i => { i.disabled = true; });
  const seen = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { seen.unobserve(e.target); showFile(e.target); } }), { rootMargin: '300px' });
  el.querySelectorAll('[data-file]').forEach(x => seen.observe(x));
}
const mb = b => (b / 1048576).toFixed(1).replace('.', ',') + ' MB';
function blobURL(b) { const u = URL.createObjectURL(b); urls.push(u); return u; }
let pdfLib;
const loadPdf = () => pdfLib ||= new Promise((ok, no) => {
  const s = document.createElement('script'); s.src = 'pdf.min.js';
  s.onload = () => { pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.js'; ok(pdfjsLib); };
  s.onerror = () => { pdfLib = null; no(new Error('PDF-Anzeige nicht geladen')); };
  document.head.append(s);
});
const action = (text, fn) => { const b = document.createElement('button'); b.className = 'link'; b.textContent = text; b.onclick = fn; return b; };
function tappable(el, fn) { el.tabIndex = 0; el.setAttribute('role', 'button'); el.onclick = fn; el.onkeydown = e => { if (e.key === 'Enter') fn(); }; }
async function showFile(box, force) {
  const f = files.get(box.dataset.file), p = box.querySelector('.cap');
  if (!f) return;
  const isPdf = /\.pdf$/i.test(f.name), isImg = IMG.test(f.name), label = p.dataset.label ||= p.textContent;
  if (!force && ((isPdf && f.size > 15e6) || (!isPdf && !isImg))) {
    p.textContent = `${label} (${mb(f.size)}) `; p.append(action('Laden', () => showFile(box, true))); return;
  }
  try {
    p.textContent = label + ' wird geladen';
    if (isImg) {
      let r;
      if (f.size < 19e6 && THUMB.test(f.name)) r = await content('files/get_thumbnail_v2', { resource: { '.tag': 'path', path: f.key }, format: 'jpeg', size: 'w1024h768', mode: 'fitone_bestfit' }).catch(e => { if (e.code !== 'conflict') throw e; });
      const b = r ? await r.blob() : await original(f);
      const img = new Image(); img.alt = label; img.src = blobURL(b); box.prepend(img);
      const open = () => openViewer(f, img.src, async () => { const o = await original(f); return { view: o, file: o }; });
      tappable(img, open); p.textContent = label + ' '; p.append(action('Original ansehen', open));
    } else if (isPdf) {
      const lib = await loadPdf(), file = await original(f);
      const doc = await lib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
      const draw = async (no, width) => {
        const pg = await doc.getPage(no), v1 = pg.getViewport({ scale: 1 }), vp = pg.getViewport({ scale: Math.min(width / v1.width, Math.sqrt(14e6 / (v1.width * v1.height))) });
        const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
        await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; return c;
      };
      const open = no => openViewer(f, null, async () => { const c = await draw(no, 3400), view = await new Promise(ok => c.toBlob(ok, 'image/jpeg', .9)); c.width = 0; return { view, file }; });
      let next = 1;
      const pages = async count => {
        for (const end = Math.min(next + count - 1, doc.numPages); next <= end; next++) {
          const no = next, c = await draw(no, Math.min(1600, (box.clientWidth || 360) * Math.min(3, devicePixelRatio || 2)));
          c.setAttribute('aria-label', `${label}, Seite ${no} vergrössern`); tappable(c, () => open(no)); box.insertBefore(c, p);
        }
      };
      await pages(5);
      if (next <= doc.numPages) {
        const b = document.createElement('button'); b.className = 'btn wide'; b.textContent = `Weitere Seiten (${doc.numPages} insgesamt)`;
        b.onclick = async () => { b.disabled = true; await pages(5); b.disabled = false; if (next > doc.numPages) b.remove(); };
        box.insertBefore(b, p);
      }
      p.textContent = label + ' '; p.append(action('Vergrössern', () => open(1)), ' ', action('Teilen', () => shareFile(file, f.name)));
    } else {
      const file = await original(f), kind = file.type.split('/')[0];
      if (kind === 'audio' || kind === 'video') { const m = document.createElement(kind); m.controls = true; m.playsInline = true; m.src = blobURL(file); box.prepend(m); }
      p.textContent = label + ' '; p.append(action('Teilen', () => shareFile(file, f.name)));
    }
  } catch (e) {
    p.textContent = label + (e instanceof TypeError ? ' (nur mit Internetverbindung) ' : ' (konnte nicht geladen werden) ');
    p.append(action('Erneut laden', () => { box.querySelectorAll('img,canvas,audio,video,.wide').forEach(x => x.remove()); showFile(box, true); }));
  }
}

/* ---------- Schreiben in _inbox ---------- */
const pad = x => String(x).padStart(2, '0');
async function renderOutbox() {
  const o = await all('outbox');
  $('outbox').innerHTML = o.length ? `<h2>Wartet auf Verbindung (${o.length})</h2>` + o.map(x => `<div class="hit"><time>${ymd(x.id)}</time><b>${esc(x.name)}</b></div>`).join('') : '';
}
async function saveNote() {
  const title = $('w-title').value.trim(), text = $('w-text').value;
  if (!title && !text.trim()) { $('w-msg').textContent = 'Schreib zuerst einen Titel oder Text.'; return; }
  $('w-save').disabled = true;
  try {
    const d = new Date(), date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const name = nfc(title).replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 120).trim()
      || `${date} ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    await tx(['outbox'], s => s.put({ id: d.getTime(), name, text: `---\ncreated: ${date}\nupdated: ${date}\n---\n${text}\n` }));
    $('w-title').value = $('w-text').value = ''; localStorage.removeItem('united-draft');
    $('w-msg').textContent = 'Gespeichert, wird hochgeladen.';
    while (syncing) await sleep(300);
    await sync();
    const left = (await all('outbox')).length;
    $('w-msg').textContent = left ? 'Auf dem Gerät gespeichert. ' + syncError : 'In _inbox abgelegt.';
  } catch (e) { $('w-msg').textContent = 'Nicht gespeichert: ' + e.message; }
  $('w-save').disabled = false; renderOutbox();
}

/* ---------- Einrichtung und Einstellungen ---------- */
function renderSetup(msg = '') {
  const el = $('setup');
  el.innerHTML = pending ? `<h1>Mit Dropbox verbinden</h1>
    <ol class="steps"><li>Öffne Dropbox, erlaube den Zugriff und kopiere den angezeigten Code.</li><li>Komm hierher zurück und füge ihn ein.</li></ol>
    <a class="btn primary wide" id="s-open" target="_blank" rel="noopener noreferrer">Dropbox öffnen</a>
    <p></p><label>Code von Dropbox<input id="s-code" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
    <button class="btn wide" id="s-done">Verbinden</button><button class="back" id="s-back">Zurück</button><p class="meta err" role="alert">${esc(msg)}</p>`
    : `<h1>UNITED auf dem iPhone</h1><p>Durchsucht deinen Vault direkt aus Dropbox. Neue Notizen landen in <code>_inbox</code>, bestehende werden nie verändert.</p>
    <label>App key deiner Dropbox-App<input id="s-key" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
    <label>Ordner in Dropbox<input id="s-root" type="text" value="${esc(DEFAULT_ROOT)}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
    <button class="btn primary wide" id="s-next">Weiter</button><p class="meta err" role="alert">${esc(msg)}</p>`;
  if (pending) {
    $('s-open').href = 'https://www.dropbox.com/oauth2/authorize?' + new URLSearchParams({ client_id: pending.appKey, response_type: 'code', token_access_type: 'offline', code_challenge: pending.challenge, code_challenge_method: 'S256', scope: 'files.metadata.read files.content.read files.content.write' });
    $('s-back').onclick = async () => { pending = null; await setMeta('pending', undefined); renderSetup(); };
    $('s-done').onclick = async () => {
      const code = $('s-code').value.trim(); if (!code) return renderSetup('Füge zuerst den Code von Dropbox ein.');
      $('s-done').disabled = true;
      try {
        const j = await tokenCall({ grant_type: 'authorization_code', code, client_id: pending.appKey, code_verifier: pending.verifier });
        auth = { appKey: pending.appKey, root: pending.root, rootReal: pending.root, refresh: j.refresh_token, access: j.access_token, exp: Date.now() + j.expires_in * 1000 };
        await setMeta('auth', auth); await setMeta('pending', undefined); pending = null;
        navigator.storage?.persist?.().catch(() => {});
        location.hash = '#/search'; route(); sync();
      } catch (e) { renderSetup(e instanceof TypeError ? 'Keine Verbindung zu Dropbox.' : 'Der Code wurde nicht angenommen. Er gilt nur einmal und nur kurz. Hol dir über «Dropbox öffnen» einen neuen.'); }
    };
  } else $('s-next').onclick = async () => {
    const appKey = $('s-key').value.trim(), root = cleanRoot($('s-root').value);
    if (!/^[a-z0-9]{10,}$/i.test(appKey)) { el.querySelector('.err').textContent = 'Der App key besteht aus Buchstaben und Zahlen. Du findest ihn im Tab «Settings» deiner Dropbox-App.'; return; }
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    pending = { appKey, root, verifier, challenge }; await setMeta('pending', pending); renderSetup();
  };
}
const cleanRoot = s => '/' + s.trim().replace(/^\/+|\/+$/g, '');
async function wipe() {
  tagRoot = null;
  await tx(['notes', 'files', 'thumbs'], (...s) => s.forEach(x => x.clear())); await setMeta('cursor', undefined);
  thumbURL.forEach(u => URL.revokeObjectURL(u)); thumbURL.clear(); thumbNone.clear();
  notes.clear(); files.clear(); indexDirty = true;
}
async function renderSettings() {
  const last = await getMeta('last'), open = [...notes.values()].filter(n => n.textRev !== n.rev).length;
  $('settings').innerHTML = `<h1>Abgleich</h1>
    <p>${notes.size} Notizen${open ? `, davon ${open} noch ohne aktuellen Text` : ''}. ${files.size} Bilder, PDFs und andere Dateien bleiben in Dropbox.</p>
    <p class="meta">${last ? 'Zuletzt vollständig abgeglichen: ' + new Date(last).toLocaleString('de-CH', { dateStyle: 'medium', timeStyle: 'short' }) : 'Noch nie vollständig abgeglichen.'}</p>
    ${syncError ? `<p class="err" role="alert">${esc(syncError)}</p>` : ''}
    <button class="btn primary wide" id="x-sync" ${syncing ? 'disabled' : ''}>Jetzt abgleichen</button>
    <h2>Vorschaubilder</h2><label class="check"><input id="x-pdf" type="checkbox" ${pdfThumbs ? 'checked' : ''}>Auch für PDF-Skizzen</label>
    <p class="meta">Dafür lädt die App jedes sichtbare PDF bis 6 MB einmal ganz. Schalte es aus, wenn du mobile Daten sparen willst.</p>
    <h2>Ordner in Dropbox</h2><label>Pfad<input id="x-root" type="text" value="${esc(auth.root)}" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
    <button class="btn wide" id="x-save" ${syncing ? 'disabled' : ''}>Pfad übernehmen und neu laden</button>
    <h2>Dieses Gerät</h2><button class="btn wide" id="x-out" ${syncing ? 'disabled' : ''}>Abmelden und Notizen vom Gerät löschen</button>
    <p class="meta">In Dropbox wird dabei nichts gelöscht.</p>`;
  $('x-pdf').onchange = e => { pdfThumbs = e.target.checked; setMeta('pdfThumbs', pdfThumbs); };
  $('x-sync').onclick = () => { sync(); renderSettings(); };
  $('x-save').onclick = async () => { auth.root = auth.rootReal = cleanRoot($('x-root').value); await setMeta('auth', auth); await wipe(); sync(); renderSettings(); };
  $('x-out').onclick = async () => {
    const n = (await all('outbox')).length;
    if (!confirm('Abmelden und alle Notizen von diesem Gerät löschen?' + (n ? ` ${n} noch nicht hochgeladene Notizen gehen verloren.` : ''))) return;
    await Promise.race([call(API + 'auth/token/revoke', () => ({})).catch(() => {}), sleep(4000)]);
    await wipe(); await tx(['outbox', 'meta'], (o, m) => { o.clear(); m.clear(); });
    localStorage.removeItem('united-draft'); auth = null; ai = null; thread = []; shown = []; location.hash = ''; route();
  };
}

/* ---------- Navigation ---------- */
let view = '', searchScroll = 0, askScroll = 0, tagScroll = 0;
function route() {
  const [path, qs] = location.hash.slice(2).split('?');
  let v = path.split('/')[0] || 'search';
  if (!['search', 'ask', 'tags', 'write', 'settings', 'note'].includes(v)) v = 'search';
  if (!auth) v = 'setup';
  if (view === 'search' && v !== 'search') searchScroll = scrollY;
  if (view === 'ask' && v !== 'ask') askScroll = scrollY;
  if (view === 'tags' && v !== 'tags') tagScroll = scrollY;
  const prev = view; view = v;
  for (const id of ['setup', 'search', 'ask', 'tags', 'write', 'settings', 'note']) $(id).hidden = id !== v;
  $('nav').hidden = !auth;
  document.querySelectorAll('nav a').forEach(a => a.getAttribute('href') === '#/' + v ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  if (v === 'setup') renderSetup();
  if (v === 'search') {
    const q = qs && new URLSearchParams(qs).get('q');
    if (q) { $('q').value = q; folder = ''; limit = 50; searchScroll = 0; history.replaceState(null, '', '#/search'); }
    renderSearch(); scrollTo(0, prev === 'search' ? 0 : searchScroll); return;
  }
  if (v === 'ask') { const d = $('ask-q')?.value; if (!asking) renderAsk(); if (d) $('ask-q').value = d; scrollTo(0, askScroll); return; }
  if (v === 'tags') { if (prev !== 'tags') renderTags(); scrollTo(0, tagScroll); return; }
  if (v === 'write') renderOutbox();
  if (v === 'settings') renderSettings();
  if (v === 'note') renderNote(safeDecode(path.slice(5)));
  scrollTo(0, 0);
}
function refreshViews() { tagRoot = null; if (view === 'search') renderSearch(); if (view === 'tags') renderTags(); if (view === 'settings') renderSettings(); if (view === 'write') renderOutbox(); }

let timer;
$('q').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { limit = 50; renderSearch(); scrollTo(0, 0); }, 120); });
$('tq').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { renderTags(); scrollTo(0, 0); }, 120); });
$('tq').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });
$('folders').addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (b) { const x = $('folders').scrollLeft; folder = b.dataset.f; limit = 50; renderSearch(); $('folders').scrollLeft = x; } });
$('more').onclick = () => { limit += 50; renderSearch(); };
$('note').addEventListener('click', e => { if (e.target.closest('.back')) history.length > 1 ? history.back() : location.hash = '#/search'; });
$('w-save').onclick = saveNote;
for (const id of ['w-title', 'w-text']) $(id).addEventListener('input', () => { try { localStorage.setItem('united-draft', JSON.stringify([$('w-title').value, $('w-text').value])); } catch {} });
addEventListener('hashchange', () => { viewer?.close(); route(); });
addEventListener('online', sync);
let lastTry = Date.now();
document.addEventListener('visibilitychange', () => { if (!document.hidden && (syncError || Date.now() - lastTry > 60000)) { lastTry = Date.now(); sync(); } });

(async () => {
  try {
    db = await openDB(); db.onversionchange = () => db.close(); status('');
    pdfThumbs = await getMeta('pdfThumbs') ?? true; pruneThumbs();
    auth = await getMeta('auth') || null; pending = await getMeta('pending') || null; ai = await getMeta('ai') || null;
    const drop = [];
    for (const n of await all('notes')) if (SKIP.test(n.rel)) drop.push(n.key); else notes.set(n.key, prepare(n));
    if (drop.length) await tx(['notes'], N => drop.forEach(k => N.delete(k)));
    for (const f of await all('files')) files.set(f.key, f);
    try { [$('w-title').value, $('w-text').value] = JSON.parse(localStorage.getItem('united-draft')) || ['', '']; } catch {}
    route(); sync();
  } catch (e) { $('setup').hidden = false; $('setup').innerHTML = `<h1>Start nicht möglich</h1><p>${esc(e.message)}</p><p>Im privaten Modus von Safari funktioniert die App nicht.</p>`; }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
