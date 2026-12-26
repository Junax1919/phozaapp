/**
 * PAMASKONG HANDOG 2026 — Relief Goods Distribution System (Backend)
 * City Government of Ozamiz · General Services Office
 *
 * Stack : Google Apps Script (V8) + Google Sheets (database) + index.html (frontend)
 * Setup : 1) Run setup() once (authorize, then read the admin password in View > Logs).
 *         2) Deploy > New deployment > Web app > Execute as: Me | Who has access: Anyone.
 *            (Anyone is required for the public landing page; staff still authenticate in-app.)
 * Roles : Admin (full) · IT (all modules except editing Admin) · Warehouse Staff · Distribution Leader
 */

const APP = {
  TZ: 'Asia/Manila', SUPPLIER: 'Robinsons Merchandise',
  SESSION_IDLE: 7200, SESSION_MAX: 21600, HASH_ROUNDS: 8, HASH_ROUNDS_V1: 1000,
  MAX_FAILS: 5, LOCK_SECONDS: 900, PUB_TTL: 600, ROWS_TTL: 600, PUB_KEY: 'pub_v3',
  FAVICON: 'https://commons.wikimedia.org/wiki/Special:FilePath/Ozamiz_City_seal.svg?width=64'
};
const ROLES = { ADMIN: 'Admin', IT: 'IT', WAREHOUSE: 'Warehouse Staff', DIST_LEAD: 'Distribution Leader' };
const SYS_COLS = ['created_at', 'created_by', 'updated_at', 'updated_by', 'deleted'];
const AUDIT_COLS = ['timestamp', 'username', 'role', 'action', 'entity', 'record_id', 'details'];

const F = (key, label, type, req, x) => Object.assign({ key: key, label: label, type: type, req: !!req }, x || {});

/* ---------- Schema: single source of truth for sheets, validation and UI forms ---------- */
const ENTITIES = {
  barangays: { sheet: 'Barangays', label: 'Barangays', one: 'Barangay', prefix: 'BRG', fields: [
    F('name', 'Barangay Name', 'text', true),
    F('schedule_date', 'Distribution Schedule', 'date', true),
    F('families', 'Target Families', 'number', true),
    F('status', 'Status', 'select', true, { opts: ['Scheduled', 'Hauled', 'Distributing', 'Completed'], def: 'Scheduled' })] },
  items: { sheet: 'Items', label: 'Goods / Items', one: 'Item', prefix: 'ITM', fields: [
    F('name', 'Item Name', 'text', true),
    F('category', 'Category', 'select', true, { opts: ['Food Pack', 'Grocery Item', 'Other'] }),
    F('unit', 'Unit', 'text', true, { def: 'pack' })] },
  deliveries: { sheet: 'Deliveries', label: 'Supplier Deliveries', one: 'Delivery', prefix: 'DLV', fields: [
    F('delivery_date', 'Delivery Date', 'date', true),
    F('item_id', 'Goods / Item', 'ref', true, { ref: 'items' }),
    F('quantity', 'Quantity', 'number', true, { min: 1 }),
    F('supplier', 'Supplier', 'text', true, { def: APP.SUPPLIER }),
    F('dr_no', 'DR / Invoice No.', 'text', false),
    F('received_by', 'Received By (GSO)', 'text', true),
    F('remarks', 'Remarks', 'textarea', false)] },
  releases: { sheet: 'Releases', label: 'Warehouse Releases (Hauling)', one: 'Release', prefix: 'REL', fields: [
    F('release_date', 'Release Date', 'date', true),
    F('barangay_id', 'Destination Barangay', 'ref', true, { ref: 'barangays' }),
    F('item_id', 'Goods / Item', 'ref', true, { ref: 'items' }),
    F('quantity', 'Quantity Released', 'number', true, { min: 1 }),
    F('hauling_lead', 'Hauling Team Lead', 'text', true),
    F('vehicle', 'Vehicle / Plate No.', 'text', false),
    F('status', 'Status', 'select', true, { opts: ['Released', 'Unloaded at Barangay'], def: 'Released' }),
    F('damage', 'Damage', 'number', true, { def: 0, appended: true }),   // sheet column is added at the end so existing rows stay aligned
    F('remarks', 'Remarks', 'textarea', false)] },
  distributions: { sheet: 'Distributions', label: 'Barangay Distribution', one: 'Distribution Record', prefix: 'DST', fields: [
    F('dist_date', 'Distribution Date', 'date', true),
    F('barangay_id', 'Barangay', 'ref', true, { ref: 'barangays' }),
    F('item_id', 'Goods / Item', 'ref', true, { ref: 'items' }),
    F('qty_delivered', 'Qty Delivered', 'number', false, { virtual: true, auto: 'qty' }),   // shown in the form only: total Quantity Released to this barangay
    F('claimed', 'Claimed', 'number', true),
    F('unclaimed', 'Return', 'number', true),   // stored in the existing "unclaimed" column
    F('damaged', 'Damaged', 'number', true),
    F('missing', 'Missing', 'number', false, { auto: 'missing', appended: true }),   // calculated on save; sheet column is added at the end so existing rows stay aligned
    F('total', 'Total', 'number', false, { virtual: true, auto: 'total' }),   // Return + Damage, form only
    F('team_lead', 'Distribution Team Lead', 'text', true),
    F('remarks', 'Remarks', 'textarea', false)] },
  returns: { sheet: 'Returns', label: 'Returns to Warehouse', one: 'Return', prefix: 'RET', fields: [
    F('return_date', 'Return Date', 'date', true),
    F('barangay_id', 'Returned From (Barangay)', 'ref', true, { ref: 'barangays' }),
    F('item_id', 'Goods / Item', 'ref', true, { ref: 'items' }),
    F('quantity', 'Quantity Returned', 'number', true, { min: 0, hint: 'Unclaimed goods returned in good condition (added back to stock).' }),
    F('damaged_qty', 'Quantity Damaged', 'number', true, { min: 0, def: 0, hint: 'Damaged goods returned to the warehouse (logged separately, not added to stock).' }),
    F('received_by', 'Received By (GSO)', 'text', true),
    F('remarks', 'Remarks', 'textarea', false)] },
  users: { sheet: 'Users', label: 'User Accounts', one: 'User', prefix: 'USR', fields: [
    F('username', 'Username', 'text', true),
    F('full_name', 'Full Name', 'text', true),
    F('email', 'Email Address', 'email', false, { appended: true }),
    F('role', 'Role', 'select', true, { opts: [ROLES.ADMIN, ROLES.IT, ROLES.WAREHOUSE, ROLES.DIST_LEAD] }),
    F('status', 'Status', 'select', true, { opts: ['Active', 'Inactive'], def: 'Active' }),
    F('password', 'Password', 'password', false)] }
};

const RA = ROLES.ADMIN, RI = ROLES.IT, RW = ROLES.WAREHOUSE, RD = ROLES.DIST_LEAD;
const WH_DATA = { r: [RA, RI, RW], c: [RA, RI, RW], u: [RA, RI, RW], d: [RA] };
const PERMS = {
  dashboard: { r: [RA, RI, RW, RD] },
  barangays: WH_DATA,
  items: WH_DATA,
  deliveries: WH_DATA,
  releases: WH_DATA,
  returns: WH_DATA,
  distributions: { r: [RA, RI, RD], c: [RA, RI, RD], u: [RA, RI, RD], d: [RA] },
  users: { r: [RA, RI], c: [RA, RI], u: [RA, RI], d: [RA] },
  audit: { r: [RA, RI, RW, RD] },
  reports: { r: [RA, RI, RW, RD] }
};

/* ---------- Web app entry (thin) ---------- */
function doGet(e) {
  const out = HtmlService.createHtmlOutputFromFile('index')
    .setTitle('Pamaskong Handog 2026 | City of Ozamiz')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  const q = (e && e.parameter) || {};
  if (q.state && (q.code || q.error)) {   // returning from Google sign-in
    let res;
    try { res = googleCallback_(q); }
    catch (err) { console.error(err); res = { error: 'Google sign-in failed. Please try again.' }; }
    out.append('<script>window.__PH_GOOGLE__=' + JSON.stringify(res).replace(/</g, '\\u003c') + ';</script>');
  }
  try {
    const r = publicReport();
    if (r && r.ok) out.append('<script>window.__PH_BOOT__=' + JSON.stringify(r.data).replace(/</g, '\\u003c') + ';</script>');
  } catch (e) { console.error(e); }
  try { out.setFaviconUrl(APP.FAVICON); } catch (e) {}
  return out;
}

const POST_API = {
  publicReport: publicReport,
  login: login,
  logout: logout,
  changePassword: changePassword,
  lookups: lookups,
  list: list,
  save: save,
  remove: remove,
  bulkAddBarangays: bulkAddBarangays,
  dashboard: dashboard,
  reportData: reportData,
  audit: audit,
  bootstrap: bootstrap,
  ping: ping,
  dataVersion: dataVersion,
  googleTokenLogin: googleTokenLogin
};

function doPost(e) {
  let res;
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const req = JSON.parse(raw);
    const fn = req && req.fn;
    const args = Array.isArray(req && req.args) ? req.args : [];
    if (!fn || !Object.prototype.hasOwnProperty.call(POST_API, fn)) {
      res = { ok: false, error: 'Unknown API action.' };
    } else {
      res = POST_API[fn].apply(null, args);
    }
  } catch (err) {
    res = { ok: false, error: (err && err.message) || 'Invalid request.' };
  }
  return ContentService.createTextOutput(JSON.stringify(res))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ---------- One-time setup ---------- */
function setup() {
  const props = PropertiesService.getScriptProperties();
  let ss = bound_();
  if (!ss) {
    const id = props.getProperty('SPREADSHEET_ID');
    ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.create('Pamaskong Handog 2026 — Database');
  }
  props.setProperty('SPREADSHEET_ID', ss.getId());
  DB_ = ss; SHEETS_ = {}; MEMO_ = {};
  Object.keys(ENTITIES).forEach(k => ensureSheet_(ss, ENTITIES[k].sheet, cols_(k), textIdx_(k)));
  try { migrateReturns_(ss.getSheetByName('Returns')); } catch (e) { console.error(e); }
  ensureSheet_(ss, 'Audit', AUDIT_COLS, AUDIT_COLS.map((c, i) => i));
  const blank = ss.getSheetByName('Sheet1');
  if (blank && ss.getSheets().length > 1 && blank.getLastRow() === 0) ss.deleteSheet(blank);

  if (!readAll_('items').length) {
    appendObj_('items', Object.assign({ id: newId_('ITM'), name: 'Pamaskong Handog Food Pack', category: 'Food Pack', unit: 'pack' }, sys_('setup')));
  }
  if (!readAll_('users').length) {
    const pw = randomPw_(), salt = Utilities.getUuid();
    appendObj_('users', Object.assign({ id: newId_('USR'), username: 'admin', full_name: 'System Administrator', role: RA, status: 'Active', salt: salt, hash: hash_(pw, salt) }, sys_('setup')));
    Logger.log('ADMIN LOGIN → username: admin | password: ' + pw + '  (change it after first sign-in)');
  }
  bust_();
  audit_({ username: 'setup', role: '-' }, 'SETUP', 'system', '', 'Database initialized');
  Logger.log('Database: ' + ss.getUrl());
}

/* Callable from the web like any public function, so it needs a one-time switch that only a project editor can set:
 * Project Settings > Script Properties > ALLOW_ADMIN_RESET = yes, then run this from the editor. */
function resetAdminPassword() {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('ALLOW_ADMIN_RESET') !== 'yes') throw new Error('Not allowed.');
  props.deleteProperty('ALLOW_ADMIN_RESET');
  const u = readAll_('users').filter(x => x.username === 'admin')[0];
  if (!u) throw new Error('Admin account not found. Run setup().');
  const pw = randomPw_(), salt = Utilities.getUuid();
  writeObj_('users', Object.assign({}, u, { salt: salt, hash: hash_(pw, salt), status: 'Active', updated_at: nowIso_(), updated_by: 'setup' }));
  revoke_(u.id);
  bust_();
  Logger.log('New admin password: ' + pw);
}

/* ---------- One-time data reset before final encoding ----------
 * Editor only: set Script Property ALLOW_DATA_RESET = yes, then run resetData.
 * Backs up the spreadsheet, then empties every data sheet except those in KEEP. */
function resetData() {
  const KEEP = ['users'];   // add 'barangays', 'items' here to keep those lists too
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('ALLOW_DATA_RESET') !== 'yes') throw new Error('Not allowed.');
  props.deleteProperty('ALLOW_DATA_RESET');

  locked_(() => {
    const names = Object.keys(ENTITIES).filter(k => KEEP.indexOf(k) < 0).map(k => ENTITIES[k].sheet).concat('Audit');
    const sheets = names.map(sheet_);   // resolve all first, so a missing sheet stops the reset before anything is cleared
    const ss = sheets[0].getParent();
    const backup = ss.copy(ss.getName() + ' BACKUP ' + Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyy-MM-dd HHmm'));
    Logger.log('Backup created: ' + backup.getUrl());
    sheets.forEach(sh => {
      const rows = sh.getLastRow() - 1;
      if (rows > 0) sh.getRange(2, 1, rows, sh.getMaxColumns()).clearContent();
    });
    SpreadsheetApp.flush();
    bust_();
    Object.keys(ENTITIES).forEach(evBump_);
    audit_({ username: 'setup', role: '-' }, 'RESET', 'system', '', 'Data cleared for final encoding');
    Logger.log('Cleared: ' + names.join(', '));
  });
  flushLive_();
}

/* ---------- Public API (no auth): aggregated landing-page report ---------- */
function publicReport() {
  return wrap_(() => {
    const c = CacheService.getScriptCache(), hit = c.get(APP.PUB_KEY);
    if (hit) return JSON.parse(hit);
    const a = aggregate_();
    const out = {
      generated: nowIso_(),
      rows: a.rows.map(r => ({ item: r.item, unit: r.unit, barangay: r.barangay, schedule_date: r.schedule_date,
        delivery_date: r.delivery_date, delivered: r.delivered, dist_date: r.dist_date,
        claimed: r.claimed, unclaimed: r.unclaimed, damaged: r.damaged })),
      barangays: a.brgy.map(b => b.name)
    };
    c.put(APP.PUB_KEY, JSON.stringify(out), APP.PUB_TTL);
    return out;
  });
}

/* ---------- Auth ---------- */
function startSession_(user, via) {
  const userRole = user.role === 'Coordinator' ? RD : user.role;
  const s = { token: Utilities.getUuid(), uid: user.id, username: user.username, name: user.full_name, role: userRole, iat: Date.now(), t: Date.now() };
  sessionPut_(s);
  audit_(s, 'LOGIN', 'users', user.id, via);
  return {
    token: s.token, user: { id: s.uid, username: s.username, name: s.name, role: s.role },
    perms: permsFor_(s.role), schema: schemaOut_(),
    lookups: cached_('lk', APP.PUB_TTL, () => lookups_()),
    boot: peekLists_(s.role)
  };
}

/* ---------- Google sign-in (OAuth 2.0 authorization code flow) ----------
 * Script Properties: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI (the /exec URL).
 * Only an Active account whose Email Address matches the Google account can sign in. */
function googleConfig_() {
  const p = PropertiesService.getScriptProperties();
  const c = { id: p.getProperty('GOOGLE_CLIENT_ID'), secret: p.getProperty('GOOGLE_CLIENT_SECRET'), redirect: p.getProperty('GOOGLE_REDIRECT_URI') };
  return c.id && c.secret && c.redirect ? c : null;
}

/* Run once from the editor to grant the external-request permission. */
function googleSignInSetup() {
  UrlFetchApp.fetch('https://accounts.google.com/.well-known/openid-configuration');
  Logger.log('External requests are authorized.');
}

function digest_(v) { return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, v)); }

/* nonce ties the sign-in to the browser that started it */
function googleAuthUrl(nonce) {
  return wrap_(() => {
    const cfg = googleConfig_();
    if (!cfg || !/^[a-f0-9]{64}$/.test(String(nonce))) return { url: '' };
    const state = Utilities.getUuid();
    CacheService.getScriptCache().put('gs_' + state, digest_(nonce), 600);
    const q = { client_id: cfg.id, redirect_uri: cfg.redirect, response_type: 'code', scope: 'openid email', state: state, prompt: 'select_account' };
    return { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + Object.keys(q).map(k => k + '=' + encodeURIComponent(q[k])).join('&') };
  });
}

/* Checks ID token claims and finds the matching Active account. */
function googleUser_(t, clientId) {
  const email = String(t.email || '').toLowerCase();
  const valid = ['accounts.google.com', 'https://accounts.google.com'].indexOf(t.iss) >= 0 && t.aud === clientId &&
    t.exp * 1000 > Date.now() && String(t.email_verified) === 'true' && (/@gmail\.com$/.test(email) || !!t.hd);
  if (!valid) return { error: 'Use a Gmail or Google Workspace account.' };
  const user = readAll_('users').filter(u => String(u.email || '').toLowerCase() === email && u.status === 'Active')[0];
  if (user) return { user: user };
  audit_({ username: '-', role: '-' }, 'LOGIN_FAILED', 'users', '', 'Google account not linked to an active user');
  return { error: 'No active staff account is linked to this Google account.' };
}

/* ---- Google button for the externally hosted frontend (no client secret needed) ---- */
const GOOGLE_WEB_CLIENT_ID = '737334843720-ddaim3vt7i9umd14vr8mlf1ti5au459m.apps.googleusercontent.com';

function googleTokenLogin(idToken) {
  return wrap_(() => {
    const clientId = GOOGLE_WEB_CLIENT_ID;
    // Google validates the signature and expiry; the claims are checked in googleUser_.
    const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(idToken || '')), { muteHttpExceptions: true });
    if (!clientId || res.getResponseCode() !== 200) throw new Error('Google sign-in failed. Please try again.');
    const found = googleUser_(JSON.parse(res.getContentText()), clientId);
    if (found.error) throw new Error(found.error);
    return startSession_(found.user, 'Google sign-in');
  });
}

function googleCallback_(q) {
  const c = CacheService.getScriptCache(), cfg = googleConfig_(), bound = c.get('gs_' + q.state);
  c.remove('gs_' + q.state);
  if (!cfg || !bound) return { error: 'The Google sign-in request expired. Please try again.' };
  if (q.error) return { error: 'Google sign-in was cancelled.' };

  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post', muteHttpExceptions: true,
    payload: { code: q.code, client_id: cfg.id, client_secret: cfg.secret, redirect_uri: cfg.redirect, grant_type: 'authorization_code' }
  });
  if (res.getResponseCode() !== 200) throw new Error('Token exchange failed: ' + res.getContentText());

  // The ID token comes straight from Google over HTTPS; its claims are still checked.
  let part = JSON.parse(res.getContentText()).id_token.split('.')[1];
  while (part.length % 4) part += '=';
  const t = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(part)).getDataAsString());
  const found = googleUser_(t, cfg.id);
  if (found.error) return found;
  const user = found.user;
  const ticket = Utilities.getUuid();
  c.put('gt_' + ticket, JSON.stringify({ uid: user.id, n: bound }), 300);
  return { ticket: ticket };
}

/* Exchanges the one-time ticket for a session, only from the browser that started the sign-in. */
function googleLogin(ticket, nonce) {
  return wrap_(() => {
    const c = CacheService.getScriptCache(), raw = c.get('gt_' + ticket);
    c.remove('gt_' + ticket);
    const t = raw ? JSON.parse(raw) : null;
    const user = t && t.n === digest_(String(nonce)) && readAll_('users').filter(u => u.id === t.uid && u.status === 'Active')[0];
    if (!user) throw new Error('Google sign-in could not be completed. Please try again.');
    return startSession_(user, 'Google sign-in');
  });
}
function login(username, password) {
  return wrap_(() => {
    const u = String(username || '').trim().toLowerCase(), pw = String(password || ''), c = CacheService.getScriptCache(), fk = 'lf_' + u;
    if (u.length > 40) throw new Error('Invalid username or password.');
    if ((+c.get(fk) || 0) >= APP.MAX_FAILS) throw new Error('Too many failed attempts. Try again in 15 minutes.');
    const user = readAll_('users').filter(x => x.username === u)[0];
    const chk = user && user.status === 'Active' ? checkPw_(pw, user) : null;
    if (!chk || !chk.ok) {
      c.put(fk, String((+c.get(fk) || 0) + 1), APP.LOCK_SECONDS);
      audit_({ username: u || '-', role: '-' }, 'LOGIN_FAILED', 'users', user ? user.id : '', 'Invalid credentials or inactive account');
      throw new Error('Invalid username or password.');
    }
    c.remove(fk);
    if (chk.legacy) {
      try {
        locked_(() => { const salt = Utilities.getUuid(); writeObj_('users', Object.assign({}, user, { salt: salt, hash: hash_(pw, salt) })); });
      } catch (e) { console.error(e); }
    }
    return startSession_(user, '');
  });
}

function logout(token) {
  return wrap_(() => {
    const c = CacheService.getScriptCache(), raw = c.get('s_' + token);
    if (raw) { audit_(JSON.parse(raw), 'LOGOUT', 'users', '', ''); c.remove('s_' + token); }
    return true;
  });
}

function changePassword(token, oldPw, newPw) {
  return api_(token, s => locked_(() => {
    newPw = String(newPw || '');
    if (newPw.length < 8) throw new Error('New password must be at least 8 characters.');
    const u = readAll_('users').filter(x => x.id === s.uid)[0];
    if (!u || !checkPw_(String(oldPw || ''), u).ok) throw new Error('Current password is incorrect.');
    if (oldPw === newPw) throw new Error('New password must differ from the current one.');
    const salt = Utilities.getUuid();
    writeObj_('users', Object.assign({}, u, { salt: salt, hash: hash_(newPw, salt), updated_at: nowIso_(), updated_by: s.username }));
    revoke_(s.uid);
    s.iat = Date.now() + 5; sessionPut_(s);
    audit_(s, 'PASSWORD_CHANGE', 'users', s.uid, '');
    return true;
  }));
}

/* ---------- Generic CRUD ---------- */
function lookups(token) { return api_(token, () => cached_('lk', APP.PUB_TTL, () => lookups_())); }

function listRows_(entity) {
  return cached_('ls_' + entity, APP.PUB_TTL, () =>
    readAll_(entity).map(clean_).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))));
}

function peekLists_(role) {
  const out = {};
  const ok = Object.keys(ENTITIES).every(e => {
    if (!(PERMS[e] && PERMS[e].r.indexOf(role) >= 0)) return true;
    const v = cget_('v_' + cv_() + '_ls_' + e);
    if (v === undefined) return false;
    out[e] = v; return true;
  });
  return ok ? out : null;
}

function list(token, entity) {
  return api_(token, s => { ent_(entity); need_(s, entity, 'r'); return listRows_(entity); });
}

/** One round-trip that returns every list the caller may read (lets the UI open each module instantly). */
function bootstrap(token) {
  return api_(token, s => {
    const lists = {};
    Object.keys(ENTITIES).forEach(e => { if (PERMS[e] && PERMS[e].r.indexOf(s.role) >= 0) lists[e] = listRows_(e); });
    const fullAgg = ['barangays', 'items', 'deliveries', 'releases', 'distributions', 'returns'].every(e => PERMS[e].r.indexOf(s.role) >= 0);
    return {
      lists: lists, stamp: Date.now(),
      lookups: cached_('lk', APP.PUB_TTL, () => lookups_()),
      dash: fullAgg ? undefined : cached_('dash', APP.PUB_TTL, () => { const a = aggregate_(); return { totals: a.totals, brgy: a.brgy, stock: a.stock }; }),
      user: { id: s.uid, username: s.username, name: s.name, role: s.role },
      perms: permsFor_(s.role), schema: schemaOut_()
    };
  });
}

function ping() { return { ok: true, data: Date.now() }; }

/** Data version for live sync: bust_() renews it on every create / update / delete, so it changes exactly when data does.
 *  One cache read and no data, so every open page can poll it every few seconds. */
function dataVersion() { return wrap_(() => cv_()); }

/** Keeps caches hot so visitors rarely hit a cold start. Run installTriggers() once. */
function warm() {
  try { Object.keys(ENTITIES).forEach(e => listRows_(e)); publicReport(); } catch (e) { console.error(e); }
}

function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'warm') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('warm').timeBased().everyMinutes(5).create();
  Logger.log('Cache warm-up trigger installed (every 5 minutes).');
}

function clearCache() { bust_(); Object.keys(ENTITIES).forEach(evBump_); flushLive_(); Logger.log('Caches cleared.'); }

function save(token, entity, rec) {
  return api_(token, s => {
    const E = ent_(entity); rec = rec || {};
    const isNew = !rec.id;
    need_(s, entity, isNew ? 'c' : 'u');
    return locked_(() => {
      const old = isNew ? null : readAll_(entity).filter(r => r.id === rec.id)[0];
      if (!isNew && !old) throw new Error('Record not found or already deleted.');
      const c = validate_(entity, rec, old);
      rules_(entity, c, old, s);
      const now = nowIso_();
      const out = isNew
        ? Object.assign({ id: newId_(E.prefix) }, c, { created_at: now, created_by: s.username, updated_at: now, updated_by: s.username, deleted: '' })
        : Object.assign({}, old, c, { updated_at: now, updated_by: s.username });
      if (entity === 'users' && rec.password) { out.salt = Utilities.getUuid(); out.hash = hash_(String(rec.password), out.salt); }
      isNew ? appendObj_(entity, out) : writeObj_(entity, out);
      if (entity === 'users' && !isNew) revoke_(out.id);
      bust_();
      audit_(s, isNew ? 'CREATE' : 'UPDATE', entity, out.id, isNew ? brief_(c) : diff_(old, c));
      return clean_(out);
    });
  });
}

function remove(token, entity, id) {
  return api_(token, s => {
    ent_(entity); need_(s, entity, 'd');
    return locked_(() => {
      const row = readAll_(entity).filter(r => r.id === id)[0];
      if (!row) throw new Error('Record not found or already deleted.');
      if (entity === 'users') {
        if (row.role === RA && s.role !== RA) throw new Error('Only an Admin can modify or delete Admin accounts.');
        if (id === s.uid) throw new Error('You cannot delete your own account.');
        if (row.role === RA && row.status === 'Active' && activeAdmins_(id) < 1) throw new Error('At least one active Admin is required.');
      }
      if (entity === 'barangays' || entity === 'items') {
        const used = ['deliveries', 'releases', 'distributions', 'returns'].some(en => readAll_(en).some(r => r.barangay_id === id || r.item_id === id));
        if (used) throw new Error('Cannot delete: this record is referenced by transactions.');
      }
      if ((entity === 'deliveries' || entity === 'returns') && stock_(row.item_id, id) < 0) throw new Error('Cannot delete: it would make warehouse stock negative.');
      if (entity === 'releases') {
        const left = sumBy_('releases', row.barangay_id, row.item_id, ['quantity'], id);
        const dep = Math.max(sumBy_('distributions', row.barangay_id, row.item_id, ['claimed', 'unclaimed', 'damaged']), sumBy_('returns', row.barangay_id, row.item_id, ['quantity', 'damaged_qty']));
        if (left < dep) throw new Error('Cannot delete: distribution/return records depend on this release.');
      }
      writeObj_(entity, Object.assign({}, row, { deleted: 'Y', updated_at: nowIso_(), updated_by: s.username }));
      if (entity === 'users') revoke_(id);
      bust_();
      audit_(s, 'DELETE', entity, id, brief_(clean_(row)));
      return true;
    });
  });
}

function bulkAddBarangays(token, names, scheduleDate) {
  return api_(token, s => {
    need_(s, 'barangays', 'c');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(scheduleDate || ''))) throw new Error('A valid schedule date is required.');
    const list = (names || []).map(n => String(n).trim()).filter(Boolean).slice(0, 100);
    if (!list.length) throw new Error('Enter at least one barangay name.');
    return locked_(() => {
      const have = readAll_('barangays').map(b => b.name.toLowerCase()), now = nowIso_();
      let added = 0, skipped = 0;
      list.forEach(n => {
        if (n.length > 100 || have.indexOf(n.toLowerCase()) >= 0) { skipped++; return; }
        appendObj_('barangays', { id: newId_('BRG'), name: n, schedule_date: scheduleDate, families: 0, status: 'Scheduled',
          created_at: now, created_by: s.username, updated_at: now, updated_by: s.username, deleted: '' });
        have.push(n.toLowerCase()); added++;
      });
      bust_();
      audit_(s, 'BULK_CREATE', 'barangays', '', 'Added ' + added + ', skipped ' + skipped);
      return { added: added, skipped: skipped };
    });
  });
}

/* ---------- Dashboard, reports, audit ---------- */
function dashboard(token) {
  return api_(token, s => {
    need_(s, 'dashboard', 'r');
    return cached_('dash', APP.PUB_TTL, () => {
      const a = aggregate_();
      return { totals: a.totals, brgy: a.brgy, stock: a.stock };
    });
  });
}

function reportData(token, from, to) {
  return api_(token, s => {
    need_(s, 'reports', 'r');
    const a = aggregate_(), im = mapBy_(readAll_('items')), bm = mapBy_(readAll_('barangays'));
    const inRange = d => (!from || d >= from) && (!to || d <= to);
    const nm = (m, id) => (m[id] || {}).name || '(removed)';
    const L = [];
    readAll_('deliveries').forEach(r => L.push({ date: r.delivery_date, type: 'Supplier Delivery', ref: r.id, item: nm(im, r.item_id), barangay: '—', inQty: r.quantity, outQty: 0, dmgQty: 0, by: r.received_by, note: r.dr_no }));
    readAll_('releases').forEach(r => L.push({ date: r.release_date, type: 'Warehouse Release', ref: r.id, item: nm(im, r.item_id), barangay: nm(bm, r.barangay_id), inQty: 0, outQty: r.quantity, dmgQty: 0, by: r.hauling_lead, note: r.vehicle }));
    readAll_('returns').forEach(r => L.push({ date: r.return_date, type: 'Return to Warehouse', ref: r.id, item: nm(im, r.item_id), barangay: nm(bm, r.barangay_id), inQty: r.quantity, outQty: 0, dmgQty: r.damaged_qty, by: r.received_by, note: r.damaged_qty ? 'Damaged ' + r.damaged_qty : '' }));
    return {
      generated: nowIso_(), by: s.name,
      rows: a.rows.filter(r => inRange(r.dist_date || r.schedule_date || r.delivery_date)),
      stock: a.stock,
      ledger: L.filter(x => inRange(x.date)).sort((x, y) => x.date.localeCompare(y.date) || x.type.localeCompare(y.type))
    };
  });
}

function audit(token, limit) {
  return api_(token, s => {
    need_(s, 'audit', 'r');
    const n = Math.min(Math.max(+limit || 300, 1), 1000);
    return cached_('audit_' + n, 30, () => {
      const sh = sheet_('Audit'), lr = sh.getLastRow();
      if (lr < 2) return [];
      const start = Math.max(2, lr - n + 1);
      return sh.getRange(start, 1, lr - start + 1, AUDIT_COLS.length).getValues()
        .map(r => ({ time: String(r[0]), user: r[1], role: r[2], action: r[3], entity: r[4], record: r[5], details: r[6] })).reverse();
    });
  });
}

/* ---------- Business rules ---------- */
function validate_(entity, rec, old) {
  const out = {};
  ENTITIES[entity].fields.forEach(f => {
    if (f.virtual || f.auto) return;   // calculated values are never taken from the request
    if (f.type === 'password') {
      const p = String(rec.password || '');
      if (!old && !p) throw new Error('Password is required for new users.');
      if (p && p.length < 8) throw new Error('Password must be at least 8 characters.');
      return;
    }
    const v = (rec[f.key] === undefined || rec[f.key] === null) ? '' : String(rec[f.key]).trim();
    if (!v) { if (f.req) throw new Error(f.label + ' is required.'); out[f.key] = ''; return; }
    if (f.type === 'number') {
      const n = Number(v), min = f.min || 0;
      if (!Number.isInteger(n) || n < min || n > 10000000) throw new Error(f.label + ' must be a whole number of at least ' + min + '.');
      out[f.key] = n;
    } else if (f.type === 'date') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(new Date(v))) throw new Error(f.label + ' is not a valid date.');
      out[f.key] = v;
    } else if (f.type === 'select') {
      if (f.opts.indexOf(v) < 0) throw new Error(f.label + ' has an invalid value.');
      out[f.key] = v;
    } else if (f.type === 'ref') {
      if (!readAll_(f.ref).some(r => r.id === v)) throw new Error(f.label + ' is invalid.');
      out[f.key] = v;
    } else {
      if (v.length > (f.type === 'textarea' ? 500 : 150)) throw new Error(f.label + ' is too long.');
      out[f.key] = v;
    }
  });
  return out;
}

function rules_(entity, c, old, s) {
  const id = old ? old.id : null;
  const dup = (en, key, val) => readAll_(en).some(r => r.id !== id && String(r[key]).toLowerCase() === String(val).toLowerCase());
  if (entity === 'barangays' && dup('barangays', 'name', c.name)) throw new Error('That barangay already exists.');
  if (entity === 'items' && dup('items', 'name', c.name)) throw new Error('That item already exists.');
  if (entity === 'users') {
    c.username = c.username.toLowerCase();
    if (!/^[a-z0-9._-]{3,30}$/.test(c.username)) throw new Error('Username: 3–30 characters (letters, numbers, . _ -).');
    if (dup('users', 'username', c.username)) throw new Error('Username is already taken.');
    c.email = c.email.toLowerCase();
    if (c.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) throw new Error('Enter a valid email address.');
    if (c.email && dup('users', 'email', c.email)) throw new Error('That email address is already in use.');
    if ((c.role === RA || (old && old.role === RA)) && s.role !== RA) throw new Error('Only an Admin can create or modify Admin accounts.');
    if (old && old.id === s.uid && (c.role !== old.role || c.status !== 'Active')) throw new Error('You cannot change your own role or deactivate yourself.');
    if (old && old.role === RA && old.status === 'Active' && (c.role !== RA || c.status !== 'Active') && activeAdmins_(id) < 1) throw new Error('At least one active Admin is required.');
  }
  if (entity === 'releases') {
    if ((c.damage || 0) > c.quantity) throw new Error('Damage cannot exceed the quantity released.');
    const avail = stock_(c.item_id, id);
    if (c.quantity > avail) throw new Error('Insufficient warehouse stock. Available: ' + avail + '.');
    const others = sumBy_('releases', c.barangay_id, c.item_id, ['quantity'], id);
    const used = Math.max(sumBy_('distributions', c.barangay_id, c.item_id, ['claimed', 'unclaimed', 'damaged']), sumBy_('returns', c.barangay_id, c.item_id, ['quantity', 'damaged_qty']));
    if (others + c.quantity < used) throw new Error('Quantity is lower than what was already distributed/returned for this barangay.');
  }
  if (entity === 'distributions') {
    const tot = c.claimed + c.unclaimed + c.damaged;
    const rel = sumBy_('releases', c.barangay_id, c.item_id, ['quantity']);
    const used = sumBy_('distributions', c.barangay_id, c.item_id, ['claimed', 'unclaimed', 'damaged'], id);
    if (used + tot > rel) throw new Error('Total exceeds the quantity released to this barangay (' + rel + '). Already recorded: ' + used + '.');
    c.missing = rel - used - tot;   // Qty Delivered − Claimed − Return − Damage (and anything other records of this barangay/item already account for)
  }
  if (entity === 'returns') {
    const rel = sumBy_('releases', c.barangay_id, c.item_id, ['quantity']);
    const ret = sumBy_('returns', c.barangay_id, c.item_id, ['quantity', 'damaged_qty'], id), tot = c.quantity + c.damaged_qty;
    if (tot < 1) throw new Error('Enter a returned quantity or a damaged quantity.');
    if (ret + tot > rel) throw new Error('Return exceeds the quantity released to this barangay (' + rel + '). Already returned: ' + ret + '.');
    if (stock_(c.item_id, id) + c.quantity < 0) throw new Error('This change would make warehouse stock negative.');
  }
}

/**
 * Warehouse on-hand = supplier deliveries - warehouse releases + good returns ("Quantity Returned").
 * Claimed goods are already inside "released", so they are never subtracted again.
 * "Quantity Damaged" on a return is logged separately and never added back to usable stock.
 */
function stock_(itemId, excludeId) {
  const sum = (en, f) => readAll_(en).filter(r => r.item_id === itemId && r.id !== excludeId).reduce((t, r) => t + r[f], 0);
  return sum('deliveries', 'quantity') - sum('releases', 'quantity') + sum('returns', 'quantity');
}

function sumBy_(entity, brgy, item, fields, excludeId) {
  return readAll_(entity).filter(r => r.barangay_id === brgy && r.item_id === item && r.id !== excludeId)
    .reduce((t, r) => t + fields.reduce((a, f) => a + r[f], 0), 0);
}

function activeAdmins_(excludeId) {
  return readAll_('users').filter(u => u.role === RA && u.status === 'Active' && u.id !== excludeId).length;
}

function aggregate_() {
  const bm = mapBy_(readAll_('barangays')), im = mapBy_(readAll_('items')), rows = {};
  const delByItem = {}, relByItem = {}, retByItem = {}, dmgByItem = {}, brgyRows = {};
  const get = (b, i) => {
    const k = b + '|' + i;
    if (!rows[k]) {
      const B = bm[b] || {}, M = im[i] || {};
      rows[k] = { barangay_id: b, barangay: B.name || '(removed)', schedule_date: B.schedule_date || '', item_id: i, item: M.name || '(removed)', unit: M.unit || '',
        delivery_date: '', delivered: 0, dist_date: '', claimed: 0, unclaimed: 0, damaged: 0, missing: 0, remarks: '', returned: 0, returned_dmg: 0 };
      (brgyRows[b] || (brgyRows[b] = [])).push(rows[k]);
    }
    return rows[k];
  };
  readAll_('deliveries').forEach(r => { delByItem[r.item_id] = (delByItem[r.item_id] || 0) + r.quantity; });
  readAll_('releases').forEach(r => {
    relByItem[r.item_id] = (relByItem[r.item_id] || 0) + r.quantity;
    const o = get(r.barangay_id, r.item_id); o.delivered += r.quantity; if (r.release_date > o.delivery_date) o.delivery_date = r.release_date;
  });
  readAll_('distributions').forEach(r => { const o = get(r.barangay_id, r.item_id); o.claimed += r.claimed; o.unclaimed += r.unclaimed; o.damaged += r.damaged; o._d = 1; const rm = String(r.remarks || '').trim(); if (rm && ('; ' + o.remarks + '; ').indexOf('; ' + rm + '; ') < 0) o.remarks += (o.remarks ? '; ' : '') + rm; if (r.dist_date > o.dist_date) o.dist_date = r.dist_date; });
  readAll_('returns').forEach(r => {
    const o = get(r.barangay_id, r.item_id);
    retByItem[r.item_id] = (retByItem[r.item_id] || 0) + r.quantity; o.returned += r.quantity;
    dmgByItem[r.item_id] = (dmgByItem[r.item_id] || 0) + r.damaged_qty; o.returned_dmg += r.damaged_qty;
  });
  Object.keys(rows).forEach(k => { const o = rows[k]; o.missing = o._d ? Math.max(0, o.delivered - o.claimed - o.unclaimed - o.damaged) : 0; delete o._d; });
  const list = Object.keys(rows).map(k => rows[k]).sort((a, b) => a.barangay.localeCompare(b.barangay) || a.item.localeCompare(b.item));

  const stock = readAll_('items').map(m => {
    const d = delByItem[m.id] || 0, rl = relByItem[m.id] || 0, rt = retByItem[m.id] || 0, dm = dmgByItem[m.id] || 0;
    return { item: m.name, unit: m.unit, delivered: d, released: rl, returned: rt, damaged: dm, onHand: d - rl + rt };
  });
  const keys = ['delivered', 'claimed', 'unclaimed', 'damaged', 'returned'];
  const brgy = readAll_('barangays').map(b => {
    const o = { id: b.id, name: b.name, schedule_date: b.schedule_date, status: b.status, delivered: 0, claimed: 0, unclaimed: 0, damaged: 0, returned: 0 };
    (brgyRows[b.id] || []).forEach(r => keys.forEach(k => { o[k] += r[k]; }));
    return o;
  }).sort((a, b) => a.name.localeCompare(b.name));
  const T = { supplied: 0, onHand: 0, released: 0, claimed: 0, unclaimed: 0, damaged: 0, returned: 0 };
  stock.forEach(x => { T.supplied += x.delivered; T.onHand += x.onHand; T.released += x.released; });
  list.forEach(r => { T.claimed += r.claimed; T.unclaimed += r.unclaimed; T.damaged += r.damaged; T.returned += r.returned; });
  T.brgyTotal = brgy.length; T.brgyDone = brgy.filter(b => b.status === 'Completed').length;
  return { rows: list, stock: stock, brgy: brgy, totals: T };
}

/* ---------- Data access layer (Sheets) ---------- */
let DB_ = null, SHEETS_ = {}, MEMO_ = {}, CV_ = null, COLS_ = {}, NUM_FLAGS_ = {}, EV_ = {};

function bound_() { try { return SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { return null; } }

function db_() {
  if (DB_) return DB_;
  DB_ = bound_();
  if (!DB_) {
    const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
    if (!id) throw new Error('System not initialized. Run setup() in the Apps Script editor.');
    DB_ = SpreadsheetApp.openById(id);
  }
  return DB_;
}

function sheet_(name) {
  if (SHEETS_[name]) return SHEETS_[name];
  const sh = db_().getSheetByName(name);
  if (!sh) throw new Error('Sheet "' + name + '" is missing. Run setup().');
  SHEETS_[name] = sh;
  return sh;
}

function ensureSheet_(ss, name, cols, textIdx) {
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold').setBackground('#14532d').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  textIdx.forEach(i => sh.getRange(2, i + 1, Math.max(sh.getMaxRows() - 1, 1), 1).setNumberFormat('@'));
  return sh;
}

function cols_(entity) {
  if (COLS_[entity]) return COLS_[entity];
  const E = ENTITIES[entity];
  // Columns are positional: fields added after go-live ({ appended: true }) go last so existing rows stay aligned.
  const stored = E.fields.filter(f => f.type !== 'password' && !f.virtual), keys = list => list.map(f => f.key);
  COLS_[entity] = ['id'].concat(keys(stored.filter(f => !f.appended)), entity === 'users' ? ['salt', 'hash'] : [], SYS_COLS, keys(stored.filter(f => f.appended)));
  return COLS_[entity];
}

function numFlags_(entity) {
  if (NUM_FLAGS_[entity]) return NUM_FLAGS_[entity];
  const numSet = {};
  ENTITIES[entity].fields.forEach(f => { if (f.type === 'number') numSet[f.key] = true; });
  NUM_FLAGS_[entity] = cols_(entity).map(k => !!numSet[k]);
  return NUM_FLAGS_[entity];
}

function textIdx_(entity) {
  const num = ENTITIES[entity].fields.filter(f => f.type === 'number').map(f => f.key);
  return cols_(entity).map((k, i) => num.indexOf(k) < 0 ? i : -1).filter(i => i >= 0);
}

function fmtDate_(d) {
  if (APP.TZ === 'Asia/Manila') return new Date(d.getTime() + 28800000).toISOString().slice(0, 10);
  return Utilities.formatDate(d, APP.TZ, 'yyyy-MM-dd');
}

/**
 * One-time upgrade of the Returns sheet. The old model stored one record per condition
 * (quantity + condition = Unclaimed/Damaged); the new model stores both quantities on one record.
 * "Damaged" rows become quantity 0 / damaged_qty N, "Unclaimed" rows keep their quantity. Idempotent.
 */
function migrateReturns_(sh) {
  if (!sh || sh.getLastRow() < 1) return false;
  const cols = cols_('returns'), ci = cols.indexOf('damaged_qty'), qi = cols.indexOf('quantity'), width = cols.length;
  if (String(sh.getRange(1, ci + 1).getValue()) !== 'condition') return false;
  const lr = sh.getLastRow(), out = [cols.slice()];
  if (lr >= 2) {
    sh.getRange(2, 1, lr - 1, width).getValues().forEach(r => {
      const row = r.slice(), q = Number(r[qi]) || 0, rawC = String(r[ci] == null ? '' : r[ci]).trim(), dmg = rawC === 'Damaged';
      row[qi] = dmg ? 0 : q; row[ci] = dmg ? q : (/^\d+$/.test(rawC) ? +rawC : 0);
      out.push(row);
    });
  }
  sh.getRange(1, 1, out.length, width).setValues(out);   // header + data in one write so readers never see a mix
  if (lr >= 2) sh.getRange(2, ci + 1, lr - 1, 1).setNumberFormat('0');
  return true;
}

function migrateReturns() { const done = migrateReturns_(sheet_('Returns')); bust_(); Logger.log(done ? 'Returns sheet upgraded.' : 'Returns sheet already up to date.'); }

/* Adds headers for appended columns on sheets created before those fields existed. Idempotent. */
function ensureAppended_(sh, entity) {
  const cols = cols_(entity);
  ENTITIES[entity].fields.filter(f => f.appended).forEach(f => {
    const col = cols.indexOf(f.key) + 1;
    if (sh.getMaxColumns() < col) sh.insertColumnsAfter(sh.getMaxColumns(), col - sh.getMaxColumns());
    const cell = sh.getRange(1, col), header = String(cell.getValue());
    if (header === f.key) return;
    if (header) throw new Error('Sheet "' + sh.getName() + '": column ' + col + ' is already in use. Move "' + header + '" further right.');
    sh.getRange(1, col, sh.getMaxRows(), 1).setNumberFormat('@');
    cell.setValue(f.key).setFontWeight('bold').setBackground('#14532d').setFontColor('#ffffff');
  });
}

function readSheet_(entity) {
  const E = ent_(entity), sh = sheet_(E.sheet), cols = cols_(entity), out = [];
  if (entity === 'returns' && migrateReturns_(sh)) bust_();
  ensureAppended_(sh, entity);
  const lr = sh.getLastRow();
  if (lr >= 2) {
    const flags = numFlags_(entity), vals = sh.getRange(2, 1, lr - 1, cols.length).getValues();
    const clen = cols.length;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i], o = { _row: i + 2 };
      for (let j = 0; j < clen; j++) {
        let x = v[j];
        if (x instanceof Date) x = fmtDate_(x);
        o[cols[j]] = flags[j] ? (Number(x) || 0) : x;
      }
      if (o.deleted !== 'Y') out.push(o);
    }
  }
  return out;
}

/** Rows come from CacheService (fast) and fall back to the sheet; every write bumps the entity version. */
function readAll_(entity) {
  if (MEMO_[entity]) return MEMO_[entity];
  ent_(entity);
  const key = 'r_' + entity + '_' + ev_(entity);
  let rows = cget_(key);
  if (rows === undefined) { rows = readSheet_(entity); cput_(key, rows, APP.ROWS_TTL); }
  MEMO_[entity] = rows;
  return rows;
}

function appendObj_(entity, o) {
  const cols = cols_(entity);
  sheet_(ENTITIES[entity].sheet).appendRow(cols.map(c => o[c] === undefined ? '' : o[c]));
  MEMO_ = {}; evBump_(entity);
}

function writeObj_(entity, o) {
  const cols = cols_(entity);
  sheet_(ENTITIES[entity].sheet).getRange(o._row, 1, 1, cols.length).setValues([cols.map(c => o[c] === undefined ? '' : o[c])]);
  MEMO_ = {}; evBump_(entity);
}

function audit_(s, action, entity, recordId, details) {
  sheet_('Audit').appendRow([nowIso_(), s.username, s.role, action, entity, recordId, String(details || '').slice(0, 900)]);
}

/* ---------- Helpers ---------- */
function wrap_(fn) {
  try { return { ok: true, data: fn() }; }
  catch (e) { if (e.message !== 'SESSION_EXPIRED') console.error(e.stack || e); return { ok: false, error: e.message }; }
}

function api_(token, fn) { const r = wrap_(() => fn(auth_(token))); flushLive_(); return r; }

/* ---------- Live channel (optional Cloudflare Worker, see realtime/README.md) ----------
 * After a change is saved, the new public report and a version signal are pushed to every open browser.
 * Needs Script Properties LIVE_PUBLISH_URL and LIVE_SECRET; without them the app keeps using polling. */
let LIVE_DIRTY_ = false;
function flushLive_() {
  if (!LIVE_DIRTY_) return;
  LIVE_DIRTY_ = false;
  try {
    const p = PropertiesService.getScriptProperties(), url = p.getProperty('LIVE_PUBLISH_URL'), secret = p.getProperty('LIVE_SECRET');
    if (!url || !secret) return;
    const r = publicReport();   // also warms the cache, so a browser that reloads right now is served instantly
    UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', headers: { Authorization: 'Bearer ' + secret }, muteHttpExceptions: true,
      payload: JSON.stringify({ type: 'data', v: cv_(), pub: r && r.ok ? r.data : null }) });
  } catch (e) { console.error(e); }   // a failed push never fails the save; clients fall back to polling
}

function locked_(fn) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(20000); } catch (e) { throw new Error('System is busy. Please try again.'); }
  try { return fn(); } finally { lock.releaseLock(); }
}

function auth_(token) {
  const c = CacheService.getScriptCache(), raw = token ? c.get('s_' + token) : null;
  if (!raw) throw new Error('SESSION_EXPIRED');
  const s = JSON.parse(raw), rv = c.get('rv_' + s.uid);
  if (Date.now() - s.iat > APP.SESSION_MAX * 1000 || (rv && +rv > s.iat)) { c.remove('s_' + token); throw new Error('SESSION_EXPIRED'); }
  MEMO_ = {};
  if (Date.now() - (s.t || 0) > 60000) { s.t = Date.now(); sessionPut_(s); }
  return s;
}

function sessionPut_(s) { CacheService.getScriptCache().put('s_' + s.token, JSON.stringify(s), APP.SESSION_IDLE); }
function revoke_(uid) { CacheService.getScriptCache().put('rv_' + uid, String(Date.now()), 21600); }
function cv_() {
  if (CV_) return CV_;
  const c = CacheService.getScriptCache();
  CV_ = c.get('cv2');
  if (!CV_) { CV_ = Utilities.getUuid().slice(0, 8); c.put('cv2', CV_, 21600); }
  return CV_;
}
const CH_ = 32000;
function cput_(key, val, ttl) {
  const s = JSON.stringify(val), n = Math.max(1, Math.ceil(s.length / CH_));
  if (n > 40) return;
  const o = {};
  for (let i = 0; i < n; i++) o[key + '#' + i] = s.substr(i * CH_, CH_);
  o[key + '#n'] = String(n);
  try { CacheService.getScriptCache().putAll(o, ttl); } catch (e) { console.error(e); }
}
function cget_(key) {
  const c = CacheService.getScriptCache(), m = c.get(key + '#n');
  if (!m) return undefined;
  const n = +m, ks = [];
  for (let i = 0; i < n; i++) ks.push(key + '#' + i);
  const all = c.getAll(ks);
  let s = '';
  for (let i = 0; i < n; i++) { const p = all[key + '#' + i]; if (p == null) return undefined; s += p; }
  try { return JSON.parse(s); } catch (e) { return undefined; }
}
function cached_(key, ttl, fn) {
  const k = 'v_' + cv_() + '_' + key, hit = cget_(k);
  if (hit !== undefined) return hit;
  const val = fn();
  cput_(k, val, ttl);
  return val;
}
function bust_() {
  const c = CacheService.getScriptCache();
  CV_ = Utilities.getUuid().slice(0, 8);
  c.put('cv2', CV_, 21600);
  c.remove(APP.PUB_KEY);
  LIVE_DIRTY_ = true;
}
function ev_(entity) {
  if (EV_[entity]) return EV_[entity];
  const c = CacheService.getScriptCache();
  let v = c.get('ev2_' + entity);
  if (!v) { v = Utilities.getUuid().slice(0, 6); c.put('ev2_' + entity, v, 21600); }
  EV_[entity] = v;
  return v;
}
function evBump_(entity) {
  const v = Utilities.getUuid().slice(0, 6);
  EV_[entity] = v;
  CacheService.getScriptCache().put('ev2_' + entity, v, 21600);
}

function need_(s, entity, op) {
  const p = PERMS[entity];
  if (!p || !p[op] || p[op].indexOf(s.role) < 0) throw new Error('Access denied for your role.');
}

function permsFor_(role) {
  const o = {};
  Object.keys(PERMS).forEach(k => { o[k] = {}; ['r', 'c', 'u', 'd'].forEach(op => { o[k][op] = !!(PERMS[k][op] && PERMS[k][op].indexOf(role) >= 0); }); });
  return o;
}

function schemaOut_() {
  const o = {};
  Object.keys(ENTITIES).forEach(k => { const E = ENTITIES[k]; o[k] = { label: E.label, one: E.one, fields: E.fields }; });
  return o;
}

function lookups_() {
  const byName = (a, b) => a.name.localeCompare(b.name);
  return {
    barangays: readAll_('barangays').map(b => ({ id: b.id, name: b.name })).sort(byName),
    items: readAll_('items').map(i => ({ id: i.id, name: i.name, unit: i.unit })).sort(byName)
  };
}

function ent_(name) {
  if (!Object.prototype.hasOwnProperty.call(ENTITIES, name)) throw new Error('Unknown module.');
  return ENTITIES[name];
}

function clean_(r) { const o = Object.assign({}, r); delete o._row; delete o.salt; delete o.hash; delete o.deleted; return o; }
function mapBy_(arr) { const m = {}; arr.forEach(r => { m[r.id] = r; }); return m; }
function nowIso_() { return Utilities.formatDate(new Date(), APP.TZ, "yyyy-MM-dd'T'HH:mm:ss"); }
function newId_(prefix) { return prefix + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase(); }
function sys_(who) { const n = nowIso_(); return { created_at: n, created_by: who, updated_at: n, updated_by: who, deleted: '' }; }
function randomPw_() { return Utilities.getUuid().replace(/-/g, '').slice(0, 12) + 'A#'; }
function brief_(c) { return JSON.stringify(c).slice(0, 800); }

function diff_(old, c) {
  const ch = Object.keys(c).filter(k => String(old[k]) !== String(c[k])).map(k => k + ': ' + old[k] + ' → ' + c[k]);
  return ch.length ? ch.join('; ') : 'No field changes';
}

function hash_(pw, salt) {
  let h = pw;
  for (let i = 0; i < APP.HASH_ROUNDS; i++) h = Utilities.base64Encode(Utilities.computeHmacSha256Signature(h + ':' + i, salt));
  return 'v2$' + h;
}

function hashV1_(pw, salt) {
  let h = salt + pw;
  for (let i = 0; i < APP.HASH_ROUNDS_V1; i++) h = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, h + salt));
  return h;
}

/** Verifies a password against either hash format. Legacy hashes pass once and are upgraded at login. */
function checkPw_(pw, user) {
  if (String(user.hash).indexOf('v2$') === 0) return { ok: hash_(pw, user.salt) === user.hash, legacy: false };
  return { ok: hashV1_(pw, user.salt) === user.hash, legacy: true };
}