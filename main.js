const { app, BrowserWindow, Menu, Tray, nativeImage, clipboard, ipcMain, dialog, shell, Notification, safeStorage } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const crypto = require("crypto");
const util = require("util");
const zlib = require("zlib");

let XLSX = null;
try { XLSX = require("xlsx"); } catch (e) { /* reported to the UI when an import is attempted */ }

/* "--service": headless server started by a Windows scheduled task at boot (before anyone signs in). It keeps its data in C:\ProgramData so it does not depend on a user profile. */
const SERVICE = process.argv.indexOf("--service") >= 0;
const SVC_DIR = path.join(process.env.ProgramData || "C:\\ProgramData", "QuotationManagement");
const SVC_TASK = "QuotationManagementService";
if (SERVICE) { try { fs.mkdirSync(SVC_DIR, { recursive: true }); app.setPath("userData", SVC_DIR); app.disableHardwareAcceleration(); } catch (e) {} }
const HIDDEN = process.argv.indexOf("--hidden") >= 0;   // started by Windows at login: stay in the tray
// Only one copy may run. A second launch must NOT start its own window/server (that was the "opens and closes in a second" flash):
// it just hands over to the running copy (see "second-instance" below) and leaves.
const GOT_LOCK = app.requestSingleInstanceLock();
if (!GOT_LOCK) { app.quit(); }

const APP_DIR = path.join(__dirname, "app");
const DEFAULT_CFG = { mode: null, port: 3210, host: "", background: true, remote: false, tailscale: true, backup: { auto: true, hours: 24, keep: 14 }, backupDir: "", alert: { on: true, n: 2, remote: true, native: true, each: true } };
let cfg = Object.assign({}, DEFAULT_CFG);
let win = null;
let tray = null;
let quitting = false;
let startHidden = HIDDEN;   // started by Windows at login ("--hidden"): run in the tray only, the window opens when the user asks (tray icon / shortcut)
let server = null;
let state = { rev: 0, data: null };

/* ---------- config (per device) ---------- */
const cfgFile = () => path.join(app.getPath("userData"), "config.json");
const dataFile = () => path.join(app.getPath("userData"), "data.json");

function loadCfg() {
  try { return Object.assign({}, DEFAULT_CFG, JSON.parse(fs.readFileSync(cfgFile(), "utf8"))); }
  catch (e) { return Object.assign({}, DEFAULT_CFG); }
}
function saveCfg(c) {
  fs.mkdirSync(path.dirname(cfgFile()), { recursive: true });
  fs.writeFileSync(cfgFile(), JSON.stringify(c, null, 2));
}
/* start with Windows, in the background (only meaningful for the installed app) */
function applyAutostart() {
  if (!app.isPackaged) return;
  try { app.setLoginItemSettings({ openAtLogin: !!(cfg.background && cfg.mode), args: ["--hidden"] }); } catch (e) {}
}

/* ---------- shared data (lives on the server device only) ---------- */
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    state = { rev: Number(s.rev) || 0, data: s.data || null };
    dataJsonCache = { rev: -1, json: "null" };
  } catch (e) { state = { rev: 0, data: null }; }
}
/* Saves answer immediately; the file is written a moment later (and always before the app exits). */
let dirtyState = false, persistTimer = null, dataJsonCache = { rev: -1, json: "null" };
function flushState() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (!dirtyState) return;
  const tmp = dataFile() + ".tmp";
  fs.mkdirSync(path.dirname(dataFile()), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, dataFile());
  dirtyState = false;
}
function persistState() {
  dirtyState = true;
  if (!persistTimer) persistTimer = setTimeout(() => { persistTimer = null; try { flushState(); } catch (e) { console.error("write failed", e); } }, 400);
}
function stateJson() {
  if (dataJsonCache.rev !== state.rev) dataJsonCache = { rev: state.rev, json: JSON.stringify(state.data) };
  return dataJsonCache.json;
}

/* ---------- users, permissions, authentication (server side; passwords never leave this process) ---------- */
const scrypt = util.promisify(crypto.scrypt);
const usersFile = () => path.join(app.getPath("userData"), "users.json");
const actFile = () => path.join(app.getPath("userData"), "activity.json");
const PERMS = ["q_add", "q_edit", "q_del", "q_send", "q_approve", "cl_add", "cl_edit", "cl_del", "pr_add", "pr_edit", "pr_del", "rq_add", "rq_edit", "rq_del", "company", "tpl", "v_q", "v_cl", "v_pr", "v_rq", "q_all", "q_export", "q_share", "rep", "imp"];
// permissions added in pv 3: accounts saved before them keep what they could already do (see everything, export, share)
const NEWP = ["v_q", "v_cl", "v_pr", "v_rq", "q_all", "q_export", "q_share", "rep", "imp"];
const LEGACY = { clients: ["cl_add", "cl_edit", "cl_del"], products: ["pr_add", "pr_edit", "pr_del"], requests: ["rq_add", "rq_edit", "rq_del"] };
const ROLES = ["Admin", "Manager", "Sales", "Accountant", "Warehouse", "Viewer", "Custom"];
const VIEWALL = ["v_q", "v_cl", "v_pr", "v_rq", "q_all"];
const PRESET = {
  Admin: PERMS,
  Manager: PERMS.filter((p) => p !== "company" && p !== "tpl"),
  Sales: VIEWALL.concat(["q_add", "q_edit", "q_send", "q_export", "q_share", "cl_add", "cl_edit", "pr_add", "pr_edit", "rq_add", "rq_edit", "rep", "imp"]),
  Accountant: VIEWALL.concat(["q_send", "q_approve", "q_export", "q_share", "rep"]),
  Warehouse: ["v_pr", "v_rq", "v_cl", "pr_add", "pr_edit", "rq_add", "rq_edit", "imp"],
  Viewer: VIEWALL.concat(["q_export", "rep"]),
  Custom: []
};
let users = [];
let activity = [];
let failedLog = [];
const failFile = () => path.join(app.getPath("userData"), "failed.json");
let failTimer;
function logFailed(username, password, ip, ua, note) {
  failedLog.push({ ts: Date.now(), user: String(username || "").slice(0, 80), pw: String(password || "").slice(0, 80), ip: ip || "", ua: ua || "", note: note || "" });
  if (failedLog.length > 500) failedLog.splice(0, failedLog.length - 500);
  clearTimeout(failTimer); failTimer = setTimeout(() => { try { writeJson(failFile(), failedLog); } catch (e) {} }, 400);
}
let actTimer = null;
const sessions = new Map();   // token -> { uid, exp, ip, ua, created, seen }
const attempts = new Map();
const checkHits = new Map();   // ip -> { n, t } rate limit for the username check

function writeJson(file, obj) {
  const tmp = file + ".tmp";
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}
function loadUsers() {
  try { users = JSON.parse(fs.readFileSync(usersFile(), "utf8")); if (!Array.isArray(users)) users = []; }
  catch (e) { users = []; }
}
const persistUsers = () => writeJson(usersFile(), users);

/* ---------- backups: manual download, automatic copies in a folder, restore ---------- */
const backupCfg = () => Object.assign({}, DEFAULT_CFG.backup, cfg.backup || {});
const backupDir = () => (cfg.backupDir && String(cfg.backupDir).trim()) || path.join(app.getPath("userData"), "backups");
const BK_NAME = /^qm-backup-[A-Za-z0-9_-]+\.(qmbk|json|json\.gz)$/;
let _bk = null;
function keyFile() { return path.join(app.getPath("userData"), "backup.key"); }
function saveBackupKey(buf) {
  let o = null;
  try { if (safeStorage && safeStorage.isEncryptionAvailable()) o = { v: 1, enc: "safe", k: safeStorage.encryptString(buf.toString("base64")).toString("base64") }; } catch (e) {}
  if (!o) o = { v: 1, enc: "plain", k: buf.toString("base64") };
  fs.writeFileSync(keyFile(), JSON.stringify(o), { mode: 0o600 });
  _bk = buf;
}
function backupKey() {
  if (_bk) return _bk;
  if (!fs.existsSync(keyFile())) { saveBackupKey(crypto.randomBytes(32)); return _bk; }
  const j = JSON.parse(fs.readFileSync(keyFile(), "utf8"));   // an unreadable key file must never be silently replaced
  const k = j.enc === "safe" ? safeStorage.decryptString(Buffer.from(j.k, "base64")) : j.k;
  const buf = Buffer.from(k, "base64");
  if (buf.length !== 32) throw new Error("bad key");
  return (_bk = buf);
}
const keyMode = () => { try { return JSON.parse(fs.readFileSync(keyFile(), "utf8")).enc; } catch (e) { return "plain"; } };
function encBackup(obj) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", backupKey(), iv);
  const ct = Buffer.concat([c.update(zlib.gzipSync(JSON.stringify(obj))), c.final()]);
  return Buffer.concat([Buffer.from("QMBK1"), iv, c.getAuthTag(), ct]);
}
/* extra keys (plain, base64) that the Windows service may also try, e.g. the key the user's own Windows account protected before the service existed */
function extraKeys() {
  try { const a = JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "backup.keys.json"), "utf8")); return (Array.isArray(a) ? a : []).map((k) => Buffer.from(String(k), "base64")).filter((b) => b.length === 32); } catch (e) { return []; }
}
function decBackup(buf) {
  if (buf.slice(0, 5).toString() === "QMBK1") {
    const keys = []; try { keys.push(backupKey()); } catch (e) {}
    extraKeys().forEach((k) => keys.push(k));
    let last = new Error("bad key");
    for (const k of keys) {
      try {
        const d = crypto.createDecipheriv("aes-256-gcm", k, buf.slice(5, 17));
        d.setAuthTag(buf.slice(17, 33));
        return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(buf.slice(33)), d.final()])).toString("utf8"));
      } catch (e) { last = e; }
    }
    throw last;
  }
  if (buf[0] === 0x1f && buf[1] === 0x8b) return JSON.parse(zlib.gunzipSync(buf).toString("utf8"));   // older, unencrypted copies
  return JSON.parse(buf.toString("utf8"));
}
let lastBackedRev = -1;
function backupObject(withUsers) {
  return { app: "qm-backup", v: 1, created: new Date().toISOString(), rev: state.rev, data: state.data, users: withUsers ? users : undefined };
}
function listBackups() {
  try {
    return fs.readdirSync(backupDir()).filter((n) => BK_NAME.test(n)).map((n) => {
      const st = fs.statSync(path.join(backupDir(), n));
      return { name: n, size: st.size, ts: st.mtimeMs };
    }).sort((a, b) => b.ts - a.ts);
  } catch (e) { return []; }
}
function makeBackup(tag) {
  if (state.data === null) return null;
  fs.mkdirSync(backupDir(), { recursive: true });
  const d = new Date(), z = (n) => String(n).padStart(2, "0");
  const name = "qm-backup-" + d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + "-" + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds()) + (tag ? "-" + tag : "") + ".qmbk";
  const file = path.join(backupDir(), name);
  fs.writeFileSync(file + ".tmp", encBackup(backupObject(true)));
  fs.renameSync(file + ".tmp", file);
  lastBackedRev = state.rev;
  const keep = Math.max(1, +backupCfg().keep || 14);
  const autos = listBackups().filter((x) => !/-(manual|pre-restore)\./.test(x.name));
  autos.slice(keep).forEach((x) => { try { fs.unlinkSync(path.join(backupDir(), x.name)); } catch (e) {} });
  return name;
}
function readBackupFile(name) {
  if (!BK_NAME.test(name)) throw new Error("bad name");
  return decBackup(fs.readFileSync(path.join(backupDir(), name)));
}
function backupTick() {
  try {
    const c = backupCfg();
    if (!c.auto || state.data === null || state.rev === lastBackedRev) return;
    const l = listBackups()[0];
    if (!l || Date.now() - l.ts >= Math.max(1, +c.hours || 24) * 3600e3) makeBackup("");
    else lastBackedRev = state.rev;
  } catch (e) { console.error("backup failed", e && e.message); }
}
setTimeout(backupTick, 30000);
setInterval(backupTick, 600000);
function loadActivity() {
  try { activity = JSON.parse(fs.readFileSync(actFile(), "utf8")); if (!Array.isArray(activity)) activity = []; }
  catch (e) { activity = []; }
  try { failedLog = JSON.parse(fs.readFileSync(failFile(), "utf8")); if (!Array.isArray(failedLog)) failedLog = []; } catch (e) { failedLog = []; }
}

/* who connected, from which IP, with what: kept for the admin "login activity" page */
function ipOf(req) {
  let a = String((req && req.socket && req.socket.remoteAddress) || "").toLowerCase().split("%")[0];
  a = a.replace(/^::ffff:/, "");
  return a === "::1" ? "127.0.0.1" : a;
}
function isPrivateIp(a) {
  if (!a) return false;
  if (a.indexOf(":") >= 0) { a = a.toLowerCase(); return a === "::1" || /^f[cd]/.test(a) || /^fe[89ab]/.test(a); }
  const p = a.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !(x >= 0 && x <= 255))) return false;
  return p[0] === 10 || p[0] === 127 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 169 && p[1] === 254);
}
function isTailscaleIp(a) {
  if (!a) return false;
  if (a.indexOf(":") >= 0) return a.toLowerCase().indexOf("fd7a:115c:a1e0:") === 0;
  const p = a.split(".").map(Number);
  return p.length === 4 && p[0] === 100 && p[1] >= 64 && p[1] <= 127;
}
function tailscaleAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((n) => (nets[n] || []).forEach((a) => { if (a.family === "IPv4" && isTailscaleIp(a.address)) out.push(a.address); }));
  return out;
}
function uaShort(req) {
  const ua = String((req && req.headers && req.headers["user-agent"]) || "");
  const osn = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  const br = /Electron\//.test(ua) ? "Desktop app" : /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return (br + (br && osn ? " / " : "") + osn).slice(0, 60);
}
function logAct(ev, username, ip, ua, note) {
  activity.push({ ts: Date.now(), ev, user: username || "", ip: ip || "", ua: ua || "", note: note || "" });
  if (activity.length > 5000) activity.splice(0, activity.length - 5000);
  clearTimeout(actTimer);
  actTimer = setTimeout(() => { try { writeJson(actFile(), activity); } catch (e) {} }, 400);
}

async function hashPw(pw, salt) { return (await scrypt(String(pw), salt, 64)).toString("hex"); }
async function makeCred(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { salt, hash: await hashPw(pw, salt) };
}
async function checkPin(u, pin) {
  if (!u.pinHash || !u.pinSalt) return false;
  const a = Buffer.from(await hashPw("pin:" + String(pin), u.pinSalt), "hex"), b = Buffer.from(u.pinHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
async function checkPw(u, pw) {
  const a = Buffer.from(await hashPw(pw, u.salt), "hex"), b = Buffer.from(u.hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function effPerms(u) {
  if (u.role === "Admin") return PERMS.slice();
  if (Array.isArray(u.perms)) {
    let a = u.perms.slice();
    if (u.pv !== 2 && u.pv !== 3) {   // accounts saved before detailed permissions: keep what they could do
      a.slice().forEach((p) => { if (LEGACY[p]) a = a.concat(LEGACY[p]); });
      if (a.indexOf("q_edit") >= 0) a.push("q_send");
    }
    if (u.pv !== 3) a = a.concat(NEWP);
    return a.filter((p, i) => PERMS.indexOf(p) >= 0 && a.indexOf(p) === i);
  }
  return (PRESET[u.role] || []).slice();
}
const pub = (u) => ({ id: u.id, username: u.username, name: u.name, email: u.email || "", phone: u.phone || "", role: u.role, perms: effPerms(u), disabled: !!u.disabled, locked: !!u.locked, hasPin: !!u.pinHash, sig: !!(u.sig && (u.sig.ar || u.sig.en)) });
const activeAdmins = () => users.filter((u) => u.role === "Admin" && !u.disabled).length;
const cleanUsername = (s) => String(s || "").trim().toLowerCase();
const validUsername = (s) => /^\S{2,40}$/.test(s);
const validPw = (s) => typeof s === "string" && s.length >= 6 && s.length <= 200;
const nextUserId = () => Date.now() * 1000 + Math.floor(Math.random() * 1000);
const cleanPerms = (a) => (Array.isArray(a) ? a.filter((p, i) => PERMS.indexOf(p) >= 0 && a.indexOf(p) === i) : null);
const sid = (token) => crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);

function newSession(u, remember, req) {
  const token = crypto.randomBytes(32).toString("hex"), now = Date.now();
  sessions.set(token, { uid: u.id, exp: now + (remember ? 30 * 86400e3 : 12 * 3600e3), ip: ipOf(req), ua: uaShort(req), created: now, seen: now });
  return token;
}
function tokenOf(req) {
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || "");
  return m ? m[1] : null;
}
function authUser(req) {
  const t = tokenOf(req), s = t && sessions.get(t);
  if (!s) return null;
  const u = users.find((x) => x.id === s.uid);
  if (s.exp <= Date.now()) { logAct("expired", u ? u.username : "", s.ip, s.ua); sessions.delete(t); return null; }
  if (!u || u.disabled) { sessions.delete(t); return null; }
  s.seen = Date.now();
  return u;
}
function dropSessions(uid, keep) {
  sessions.forEach((s, t) => { if (s.uid === uid && t !== keep) sessions.delete(t); });
}
function lockWait(key) {
  const a = attempts.get(key);
  return a && a.until > Date.now() ? Math.ceil((a.until - Date.now()) / 1000) : 0;
}
const ipFails = new Map();   // ip -> { n, t } wrong passwords from one address across any usernames (15 min window)
const alertCfg = () => Object.assign({}, DEFAULT_CFG.alert, cfg.alert || {});
function secAlert(kind, username, ip, ua, count, extra) {
  const a = alertCfg();
  if (!a.on) return;
  logAct("alert", username, ip, ua, kind + "|" + count + "|" + (extra || ""));
  if (a.native && Notification) {
    try {
      const body = kind === "locked" ? "تم حظر الحساب بعد 10 محاولات / Account locked after 10 failed attempts: " + username + " - " + ip : kind === "remote"
        ? "تسجيل دخول من خارج الشبكة / Sign-in from outside the network: " + username + " - " + ip
        : count + " كلمات مرور خاطئة / wrong passwords: " + (username || "?") + " - " + ip;
      new Notification({ title: "تنبيه أمان / Security alert", body }).show();
    } catch (e) {}
  }
}
function notifyLogin(kind, username, ip, ua) {
  const a = alertCfg();
  if (!a.native || !a.each || !Notification) return;
  try {
    const t = { login: "تسجيل دخول / Sign-in", fail: "محاولة دخول فاشلة / Failed sign-in", locked: "تم حظر حساب / Account locked" }[kind] || "Sign-in";
    new Notification({ title: t, body: (username || "?") + " - " + ip + (ua ? " - " + ua : ""), silent: false }).show();
  } catch (e) {}
}
function bumpFail(u, ip, ua) {
  u.fails = (u.fails || 0) + 1;
  if (u.fails >= 10 && !u.locked) {
    u.locked = true; persistUsers();
    logAct("account_locked", u.username, ip, ua, "10 failed attempts");
    secAlert("locked", u.username, ip, ua, u.fails, "1"); notifyLogin("locked", u.username, ip, ua);
  }
}
function failedAlert(key, username, ip, ua, exists, kind) {
  const a = alertCfg(), un = (attempts.get(key) || {}).n || 0, now = Date.now();
  let f = ipFails.get(ip);
  if (!f || now - f.t > 900000) f = { n: 0, t: now };
  f.n++; f.t = now; ipFails.set(ip, f);
  if (ipFails.size > 5000) ipFails.clear();
  if (!a.on) return;
  const thr = Math.max(1, +a.n || 2);
  if (un === thr || un === 5 || f.n % thr === 0) secAlert(kind || "fail", username, ip, ua, Math.max(un, f.n), exists ? "1" : "0");
}
function failed(key) {
  const a = attempts.get(key) || { n: 0, until: 0 };
  a.n++;
  if (a.n >= 5 && !process.env.QM_TEST_LOCK) a.until = Date.now() + Math.min(300, 30 * Math.pow(2, a.n - 5)) * 1000;
  a.t = Date.now();
  attempts.set(key, a);
  if (attempts.size > 5000) {
    const now = Date.now();
    attempts.forEach((v, k) => { if (v.until < now && now - (v.t || 0) > 3600000) attempts.delete(k); });
    if (attempts.size > 20000) attempts.clear();
  }
}
const ownIps = () => { const o = ["127.0.0.1"]; const nets = os.networkInterfaces(); Object.keys(nets).forEach((n) => (nets[n] || []).forEach((a) => { if (a.family === "IPv4") o.push(a.address); })); return o; };
const isLocal = (req) => { const a = ipOf(req); return a === "127.0.0.1" || (cfg.bind && cfg.bind !== "0.0.0.0" && a === cfg.bind); };
const lockExempt = (req) => !process.env.QM_TEST_LOCK && isLocal(req);

/* ---------- which permission does a change to the shared data need? ---------- */
function canon(v) {
  if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
const same = (a, b) => canon(a) === canon(b);
// templates: new design keys added by an app update are not a "change" made by the user
function tplEq(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (const nt of b) {
    const ot = a.find((x) => x.id === nt.id);
    if (!ot || ot.name !== nt.name || !!ot.b !== !!nt.b) return false;
    const od = ot.d || {}, nd = nt.d || {};
    for (const k of Object.keys(nd)) if (k in od && !same(od[k], nd[k])) return false;
    for (const k of Object.keys(od)) if (!(k in nd)) return false;
  }
  return true;
}
function settingsChanged(o, n) {
  o = o || {}; n = n || {};
  const hasT = Array.isArray(o.templates), keys = new Set(Object.keys(o).concat(Object.keys(n)));
  for (const k of keys) {
    if (k === "templates") { if (hasT && !tplEq(o.templates, n.templates)) return true; continue; }
    if (k === "defaultTpl") { if (hasT && o.defaultTpl !== n.defaultTpl) return true; continue; }
    if (k === "cc" && o.cc === undefined && n.cc === "20") continue;
    if (!same(o[k], n[k])) return true;
  }
  return false;
}
function listNeed(o, n, pf, need) {
  const om = new Map((o || []).map((x) => [String(x && x.id), x])), nm = new Map((n || []).map((x) => [String(x && x.id), x]));
  nm.forEach((x, id) => { if (!om.has(id)) need.add(pf + "_add"); else if (!same(om.get(id), x)) need.add(pf + "_edit"); });
  om.forEach((x, id) => { if (!nm.has(id)) need.add(pf + "_del"); });
}
const APPR_KEYS = ["appr", "stamp", "sig"];
function quoteNeed(a, b, need) {
  const strip = (q) => { const c = Object.assign({}, q); delete c.status; APPR_KEYS.forEach((k) => delete c[k]); if (c.by && typeof c.by === "object") { c.by = Object.assign({}, c.by); delete c.by.uid; } return c; };
  if (!same(strip(a), strip(b))) need.add("q_edit");
  if (a.status !== b.status) need.add("q_send");
  const uidChanged = (a.sig || b.sig) && !same((a.by || {}).uid, (b.by || {}).uid);
  if (APPR_KEYS.some((k) => !same(a[k], b[k])) || uidChanged) need.add("q_approve");
}
function needPerms(o, n) {
  o = o || {}; n = n || {};
  const need = new Set();
  listNeed(o.clients, n.clients, "cl", need);
  listNeed(o.products, n.products, "pr", need);
  listNeed(o.requests, n.requests, "rq", need);
  if (!same(o.companies, n.companies)) need.add("company");
  if (settingsChanged(o.settings, n.settings)) need.add("tpl");
  const oq = new Map((o.quotations || []).map((q) => [String(q.id), q])), nq = new Map((n.quotations || []).map((q) => [String(q.id), q]));
  nq.forEach((q, id) => {
    if (!oq.has(id)) { need.add("q_add"); if (q.sig || q.stamp || q.appr) need.add("q_approve"); }
    else if (!same(oq.get(id), q)) quoteNeed(oq.get(id), q, need);
  });
  oq.forEach((q, id) => { if (!nq.has(id)) need.add("q_del"); });
  return Array.from(need);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("too big"), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch (e) { reject(Object.assign(new Error("bad json"), { code: 400 })); }
    });
    req.on("error", reject);
  });
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mp3": "audio/mpeg",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".ttf": "font/ttf", ".mp3": "audio/mpeg"
};

function sendRaw(res, code, body, headers) {
  const h = Object.assign({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Vary": "Accept-Encoding" }, headers);
  const ae = (res.req && res.req.headers["accept-encoding"]) || "";
  if (body.length > 1024 && /\bgzip\b/.test(ae)) {
    return zlib.gzip(body, { level: 1 }, (err, z) => {
      if (err) { res.writeHead(code, h); return res.end(body); }
      h["Content-Encoding"] = "gzip"; res.writeHead(code, h); res.end(z);
    });
  }
  res.writeHead(code, h); res.end(body);
}
function sendJson(res, code, obj) { sendRaw(res, code, JSON.stringify(obj), { "Content-Type": "application/json; charset=utf-8" }); }

async function handleApi(req, res, p) {
  const m = req.method, ip = ipOf(req), ua = uaShort(req);

  /* ----- public: auth ----- */
  if (p === "/api/auth/check" && m === "POST") {
    /* tells the login form whether a username exists - only to devices on the local network (no username probing from outside) */
    const ip0 = ipOf(req), now0 = Date.now();
    const c0 = checkHits.get(ip0) || { n: 0, t: now0 };
    if (now0 - c0.t > 60000) { c0.n = 0; c0.t = now0; }
    if (++c0.n > 30) { checkHits.set(ip0, c0); return sendJson(res, 429, { error: "locked", wait: 30 }); }
    checkHits.set(ip0, c0);
    const b0 = await readBody(req, 2000);
    if (!isPrivateIp(ip0)) return sendJson(res, 200, { ok: true });
    const un0 = cleanUsername(b0.username), u0 = users.find((x) => x.username === un0);
    return sendJson(res, 200, { ok: !!(u0 && !u0.disabled) });
  }
  if (p === "/api/auth/status" && m === "GET") return sendJson(res, 200, { setup: users.length === 0, canSetup: isLocal(req) });

  if (p === "/api/auth/setup" && m === "POST") {
    if (users.length) return sendJson(res, 403, { error: "forbidden" });
    // The very first admin can only be created from the server device itself, so nobody else on the network can claim the system.
    if (!isLocal(req)) return sendJson(res, 403, { error: "setup_local" });
    const b = await readBody(req, 1e5), username = cleanUsername(b.username);
    if (!validUsername(username)) return sendJson(res, 400, { error: "bad_username" });
    if (!validPw(b.password)) return sendJson(res, 400, { error: "weak" });
    const u = Object.assign({ id: nextUserId(), username, name: String(b.name || username).trim().slice(0, 100) || username, email: "", role: "Admin" }, await makeCred(b.password));
    users.push(u); persistUsers();
    logAct("setup", u.username, ip, ua);
    return sendJson(res, 200, { token: newSession(u, false, req), user: pub(u) });
  }

  if (p === "/api/auth/login" && m === "POST") {
    const b = await readBody(req, 1e5), username = cleanUsername(b.username), key = ip + "|" + username;
    const wait = lockWait(key);
    if (wait) { logAct("locked", username, ip, ua); return sendJson(res, 429, { error: "locked", wait }); }
    const u = users.find((x) => x.username === username);
    // hash even for unknown users so response time does not reveal which usernames exist
    const ok = u ? await checkPw(u, b.password || "") : (await hashPw(b.password || "", "0".repeat(32)), false);
    if (!ok) {
      failed(key); if (u && !lockExempt(req)) bumpFail(u, ip, ua);
      logAct("login_failed", username, ip, ua); logFailed(username, b.password, ip, ua, u ? "" : "unknown user"); failedAlert(key, username, ip, ua, !!u); notifyLogin("fail", username, ip, ua);
      return sendJson(res, 401, { error: "bad_login" });
    }
    if (u.disabled) { logAct("login_failed", username, ip, ua, "disabled"); return sendJson(res, 403, { error: "disabled" }); }
    if (u.locked && !lockExempt(req)) { logAct("login_failed", username, ip, ua, "account locked"); notifyLogin("fail", username, ip, ua); return sendJson(res, 423, { error: "account_locked" }); }
    if (cfg.pinReq !== false && (process.env.QM_TEST_PUBLIC || !isPrivateIp(ip))) {   // outside the local network (public IP or Tailscale): a secret PIN is required as well (the admin can switch this off)
      if (!u.pinHash) { logAct("login_failed", username, ip, ua, "no pin set"); return sendJson(res, 403, { error: "pin_setup" }); }
      if (!b.pin) return sendJson(res, 200, { needPin: true });
      if (!(await checkPin(u, b.pin))) {
        failed(key); bumpFail(u, ip, ua);
        logAct("login_failed", username, ip, ua, "wrong pin"); failedAlert(key, username, ip, ua, true); notifyLogin("fail", username, ip, ua);
        return sendJson(res, 401, { error: "bad_pin" });
      }
    }
    attempts.delete(key); u.fails = 0;
    logAct("login", u.username, ip, ua); notifyLogin("login", u.username, ip, ua);
    if (alertCfg().remote && !isPrivateIp(ip) && !isTailscaleIp(ip)) secAlert("remote", u.username, ip, ua, 0, "");
    return sendJson(res, 200, { token: newSession(u, !!b.remember, req), user: pub(u) });
  }

  /* ----- everything below needs a valid session ----- */
  const me = authUser(req);
  if (!me) return sendJson(res, 401, { error: "auth" });
  const myPerms = effPerms(me);

  /* the owner of a signature must confirm with their own username and password before it is placed on a quotation */
  if (p === "/api/sig/verify" && m === "POST") {
    const b = await readBody(req, 1e5), username = cleanUsername(b.username), key = ip + "|" + username;
    const wait = lockWait(key);
    if (wait) { logAct("locked", username, ip, ua); return sendJson(res, 429, { error: "locked", wait }); }
    const u = users.find((x) => x.username === username);
    const ok = u ? await checkPw(u, b.password || "") : (await hashPw(b.password || "", "0".repeat(32)), false);
    if (!ok || u.disabled) { failed(key); logAct("sign_failed", username, ip, ua, "by " + me.username); failedAlert(key, username, ip, ua, !!u, "sigfail"); return sendJson(res, 403, { error: "bad_login" }); }
    attempts.delete(key);
    if (effPerms(u).indexOf("q_approve") < 0) return sendJson(res, 403, { error: "no_perm" });
    const hasSig = !!(u.sig && (u.sig.ar || u.sig.en));
    if (!hasSig && b.needSig !== false) return sendJson(res, 409, { error: "no_sig" });
    logAct("sign", u.username, ip, ua, "by " + me.username);
    return sendJson(res, 200, { uid: u.id, name: u.name, hasSig });
  }

  if (p === "/api/auth/me" && m === "GET") return sendJson(res, 200, { user: pub(me) });
  if (p === "/api/auth/logout" && m === "POST") {
    sessions.delete(tokenOf(req)); logAct("logout", me.username, ip, ua);
    return sendJson(res, 200, { ok: true });
  }

  if (p === "/api/state" && m === "GET") return sendRaw(res, 200, '{"rev":' + state.rev + ",\"data\":" + stateJson() + ",\"users\":" + JSON.stringify(users.map(pub)) + "}", { "Content-Type": "application/json; charset=utf-8" });
  if (p === "/api/rev" && m === "GET") return sendJson(res, 200, { rev: state.rev });

  if (p === "/api/state" && m === "PUT") {
    const b = await readBody(req, 50 * 1024 * 1024);
    if (!b || typeof b.data !== "object" || b.data === null) return sendJson(res, 400, { error: "bad data" });
    // Someone else saved first: tell the client so it reloads instead of overwriting.
    if (Number(b.rev) !== state.rev) return sendJson(res, 409, { rev: state.rev });
    delete b.data.users; // user accounts are only changed through /api/users
    const need = state.data === null ? (myPerms.length ? [] : ["q_add"]) : needPerms(state.data, b.data);
    if (need.some((x) => myPerms.indexOf(x) < 0)) return sendJson(res, 403, { error: "forbidden", need });
    state = { rev: state.rev + 1, data: b.data };
    try { persistState(); } catch (e) { return sendJson(res, 500, { error: "write failed" }); }
    return sendJson(res, 200, { rev: state.rev });
  }

  /* ----- admin: user management, login activity, active sessions ----- */
  if (p === "/api/users" && m === "GET") return sendJson(res, 200, { users: users.map(pub) });

  if (p === "/api/sigs" && m === "GET") {
    const out = {};
    users.forEach((u) => { if (u.sig && (u.sig.ar || u.sig.en)) out[u.id] = { ar: u.sig.ar || "", en: u.sig.en || "", name: u.name || "" }; });
    return sendJson(res, 200, { sigs: out });
  }

  const adminOnly = p.indexOf("/api/users") === 0 || p.indexOf("/api/alert") === 0 || p.indexOf("/api/backup") === 0 || p === "/api/activity" || p === "/api/blocked" || p.indexOf("/api/sessions") === 0;
  if (adminOnly && me.role !== "Admin" && !(m === "PUT" && new RegExp("^/api/users/" + me.id + "$").test(p))) return sendJson(res, 403, { error: "forbidden" });

  /* a real PDF made on the server PC, for browsers (phones) that cannot save a PDF themselves */
  if (p === "/api/pdf" && m === "POST") {
    if (myPerms.indexOf("q_export") < 0 && myPerms.indexOf("rep") < 0) return sendJson(res, 403, { error: "no_perm" });
    const b = await readBody(req, 30 * 1024 * 1024);
    if (typeof b.html !== "string" || b.html.length < 20) return sendJson(res, 400, { error: "bad_request" });
    try { const pdf = await renderPdf(b.html); res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length, "Cache-Control": "no-store" }); return res.end(pdf); }
    catch (e) { return sendJson(res, 500, { error: "pdf_failed" }); }
  }

  if (p === "/api/backup/settings" && m === "GET") return sendJson(res, 200, { backup: backupCfg(), dir: backupDir(), list: listBackups(), keyMode: keyMode() });
  if (p === "/api/backup/settings" && m === "PUT") {
    const b = await readBody(req, 1e4), o = b && b.backup || {}, h = Math.round(Number(o.hours)), k = Math.round(Number(o.keep));
    if (!(h >= 1 && h <= 720) || !(k >= 1 && k <= 100)) return sendJson(res, 400, { error: "bad_value" });
    cfg.backup = { auto: !!o.auto, hours: h, keep: k };
    saveCfg(cfg);
    return sendJson(res, 200, { backup: backupCfg() });
  }
  if (p === "/api/backup/run" && m === "POST") {
    try { const n = makeBackup("manual"); return sendJson(res, n ? 200 : 400, n ? { name: n, list: listBackups() } : { error: "no_data" }); }
    catch (e) { return sendJson(res, 500, { error: "write failed" }); }
  }
  if (p === "/api/backup/export" && m === "GET") {
    const nm = new URL(req.url, "http://x").searchParams.get("name");
    try { const buf = encBackup(nm ? readBackupFile(nm) : backupObject(true)); return sendJson(res, 200, { b64: buf.toString("base64") }); }
    catch (e) { return sendJson(res, 404, { error: "not_found" }); }
  }
  if (p === "/api/backup/key" && m === "GET") {
    try { logAct("key_export", me.username, ip, ua); return sendJson(res, 200, { key: backupKey().toString("base64") }); } catch (e) { return sendJson(res, 500, { error: "key" }); }
  }
  if (p === "/api/backup/key" && m === "POST") {
    const b = await readBody(req, 1e4), k = Buffer.from(String(b.key || ""), "base64");
    if (k.length !== 32) return sendJson(res, 400, { error: "bad_key" });
    try { saveBackupKey(k); logAct("key_import", me.username, ip, ua); return sendJson(res, 200, { keyMode: keyMode() }); } catch (e) { return sendJson(res, 500, { error: "key" }); }
  }
  if (p === "/api/backup/delete" && m === "POST") {
    const b = await readBody(req, 1e4);
    try { if (!BK_NAME.test(b.name)) throw 0; fs.unlinkSync(path.join(backupDir(), b.name)); } catch (e) { return sendJson(res, 404, { error: "not_found" }); }
    return sendJson(res, 200, { list: listBackups() });
  }
  if (p === "/api/backup/restore" && m === "POST") {
    const b = await readBody(req, 60 * 1024 * 1024);
    let obj;
    try { obj = b.name ? readBackupFile(b.name) : b.file ? decBackup(Buffer.from(String(b.file), "base64")) : b.backup; }
    catch (e) { return sendJson(res, b.file || b.name ? 400 : 404, { error: b.file || b.name ? "decrypt_failed" : "not_found" }); }
    if (!obj || obj.app !== "qm-backup" || !obj.data || typeof obj.data !== "object" || Array.isArray(obj.data)) return sendJson(res, 400, { error: "bad_backup" });
    const withUsers = !!b.users && Array.isArray(obj.users);
    if (withUsers && !obj.users.some((u) => u && u.role === "Admin" && !u.disabled && u.hash)) return sendJson(res, 400, { error: "no_admin" });
    try { makeBackup("pre-restore"); } catch (e) {}
    delete obj.data.users;
    state = { rev: state.rev + 1, data: obj.data };
    if (withUsers) { users = obj.users; persistUsers(); const keepTok = tokenOf(req); sessions.forEach((s, t) => { if (t !== keepTok && !users.some((u) => u.id === s.uid)) sessions.delete(t); }); }
    try { persistState(); flushState(); } catch (e) { return sendJson(res, 500, { error: "write failed" }); }
    logAct("restore", me.username, ip, ua, withUsers ? "users" : "");
    return sendJson(res, 200, { rev: state.rev });
  }
  if (p === "/api/alert-settings" && m === "GET") return sendJson(res, 200, { alert: alertCfg(), pinReq: cfg.pinReq !== false });
  if (p === "/api/alert-settings" && m === "PUT") {
    const b = await readBody(req, 1e4), o = b && b.alert || {}, n = Math.round(Number(o.n));
    if (!(n >= 1 && n <= 10)) return sendJson(res, 400, { error: "bad_value" });
    cfg.alert = { on: !!o.on, n, remote: !!o.remote, native: !!o.native, each: o.each !== false };
    if (b.pinReq !== undefined) { cfg.pinReq = !!b.pinReq; logAct("pin_policy", me.username, ip, ua, cfg.pinReq ? "on" : "off"); }
    saveCfg(cfg);
    return sendJson(res, 200, { alert: alertCfg(), pinReq: cfg.pinReq !== false });
  }
  if (p === "/api/alerts" && m === "GET") {
    const since = Number(new URL(req.url, "http://x").searchParams.get("since")) || 0;
    return sendJson(res, 200, { items: activity.filter((e) => e.ev === "alert" && e.ts > since).slice(-10) });
  }

  if (p === "/api/blocked" && m === "GET") {
    return sendJson(res, 200, { locked: users.filter((x) => x.locked).map((x) => ({ id: x.id, username: x.username, name: x.name, fails: x.fails || 0, tries: failedLog.filter((f) => f.user === x.username).slice(-10).reverse() })), recent: failedLog.slice(-100).reverse() });
  }
  if (p === "/api/blocked" && m === "DELETE") { failedLog = []; try { writeJson(failFile(), failedLog); } catch (e) {} return sendJson(res, 200, { ok: true }); }
  if (p === "/api/activity" && m === "GET") return sendJson(res, 200, { items: activity.slice(-1000).reverse() });

  if (p === "/api/sessions" && m === "GET") {
    const now = Date.now(), t0 = tokenOf(req), out = [];
    sessions.forEach((s, t) => {
      const u = users.find((x) => x.id === s.uid);
      if (s.exp > now && u && !u.disabled) out.push({ id: sid(t), username: u.username, name: u.name, ip: s.ip, ua: s.ua, created: s.created, seen: s.seen, current: t === t0 });
    });
    return sendJson(res, 200, { sessions: out.sort((a, b) => b.seen - a.seen) });
  }
  const sm = /^\/api\/sessions\/([0-9a-f]{16})$/.exec(p);
  if (sm && m === "DELETE") {
    let hit = false;
    sessions.forEach((s, t) => {
      if (sid(t) !== sm[1]) return;
      const u = users.find((x) => x.id === s.uid);
      logAct("revoked", u ? u.username : "", s.ip, s.ua, me.username);
      sessions.delete(t); hit = true;
    });
    return sendJson(res, hit ? 200 : 404, hit ? { ok: true } : { error: "not_found" });
  }

  if (p === "/api/users" && m === "POST") {
    const b = await readBody(req, 1e5), username = cleanUsername(b.username);
    if (!validUsername(username)) return sendJson(res, 400, { error: "bad_username" });
    if (users.some((x) => x.username === username)) return sendJson(res, 409, { error: "exists" });
    if (!validPw(b.password)) return sendJson(res, 400, { error: "weak" });
    if (ROLES.indexOf(b.role) < 0) return sendJson(res, 400, { error: "bad_role" });
    const perms = cleanPerms(b.perms) || PRESET[b.role].slice();
    const u = Object.assign({ id: nextUserId(), username, name: String(b.name || username).trim().slice(0, 100) || username, email: String(b.email || "").trim().slice(0, 200), phone: String(b.phone || "").trim().slice(0, 30), role: b.role, perms, pv: 3, disabled: false }, await makeCred(b.password));
    users.push(u); persistUsers();
    return sendJson(res, 200, { user: pub(u) });
  }

  const um = /^\/api\/users\/(\d+)$/.exec(p);
  if (um && (m === "PUT" || m === "DELETE")) {
    const t = users.find((x) => String(x.id) === um[1]);
    if (!t) return sendJson(res, 404, { error: "not_found" });
    const self = t.id === me.id, isAdmin = me.role === "Admin";

    if (m === "DELETE") {
      if (self) return sendJson(res, 409, { error: "self_delete" });
      if (t.role === "Admin" && !t.disabled && activeAdmins() <= 1) return sendJson(res, 409, { error: "last_admin" });
      users = users.filter((x) => x !== t); persistUsers(); dropSessions(t.id);
      return sendJson(res, 200, { ok: true });
    }

    const b = await readBody(req, 6e5);
    if (b.sig !== undefined) {
      const ok = (v) => v === "" || (typeof v === "string" && v.length <= 200000 && /^data:image\/png;base64,[A-Za-z0-9+\/=]+$/.test(v));
      const sg = b.sig && typeof b.sig === "object" ? b.sig : {};
      if ((sg.ar !== undefined && !ok(sg.ar)) || (sg.en !== undefined && !ok(sg.en))) return sendJson(res, 400, { error: "bad_sig" });
      t.sig = { ar: sg.ar !== undefined ? sg.ar : (t.sig && t.sig.ar) || "", en: sg.en !== undefined ? sg.en : (t.sig && t.sig.en) || "" };
    }
    if (isAdmin) {
      if (b.role !== undefined && ROLES.indexOf(b.role) < 0) return sendJson(res, 400, { error: "bad_role" });
      const losesAdmin = (b.role !== undefined && b.role !== "Admin") || b.disabled === true;
      if (t.role === "Admin" && !t.disabled && losesAdmin && activeAdmins() <= 1) return sendJson(res, 409, { error: "last_admin" });
      if (self && b.disabled === true) return sendJson(res, 409, { error: "self_disable" });
    }
    let cred = null;
    if (b.password) {
      if (!validPw(b.password)) return sendJson(res, 400, { error: "weak" });
      if (self && !(await checkPw(t, b.currentPassword || ""))) return sendJson(res, 403, { error: "bad_current" });
      cred = await makeCred(b.password);
    }
    let pinCred = null;
    if (b.pin !== undefined) {
      if (self && !(await checkPw(t, b.currentPassword || ""))) return sendJson(res, 403, { error: "bad_current" });
      if (b.pin === "") pinCred = { clear: true };
      else if (!/^\d{4,8}$/.test(String(b.pin))) return sendJson(res, 400, { error: "bad_pin_fmt" });
      else { const salt = crypto.randomBytes(16).toString("hex"); pinCred = { pinSalt: salt, pinHash: await hashPw("pin:" + b.pin, salt) }; }
    }
    if (pinCred) { if (pinCred.clear) { delete t.pinHash; delete t.pinSalt; } else Object.assign(t, pinCred); }
    if (b.name !== undefined) t.name = String(b.name).trim().slice(0, 100) || t.name;
    if (b.email !== undefined) t.email = String(b.email).trim().slice(0, 200);
    if (b.phone !== undefined) t.phone = String(b.phone).trim().slice(0, 30);
    if (isAdmin) {
      if (b.role !== undefined) { t.role = b.role; t.pv = 3; if (!Array.isArray(b.perms)) t.perms = PRESET[b.role].slice(); }
      if (Array.isArray(b.perms)) { t.perms = cleanPerms(b.perms); t.pv = 3; }
      if (b.unlock) { t.locked = false; t.fails = 0; attempts.forEach((v, k) => { if (k.split("|")[1] === t.username) attempts.delete(k); }); logAct("account_unlocked", t.username, ip, ua, "by " + me.username); }
      if (b.disabled !== undefined) { t.disabled = !!b.disabled; if (t.disabled) dropSessions(t.id); }
    }
    if (cred) { Object.assign(t, cred); dropSessions(t.id, self ? tokenOf(req) : null); }
    persistUsers();
    return sendJson(res, 200, { user: pub(t) });
  }

  return sendJson(res, 404, { error: "not_found" });
}

let xlsxBuf = null;
function serveXlsx(res) {
  try {
    if (!xlsxBuf) xlsxBuf = fs.readFileSync(require.resolve("xlsx/dist/xlsx.full.min.js"));
    res.writeHead(200, { "Content-Type": MIME[".js"], "Cache-Control": "public, max-age=86400" });
    res.end(xlsxBuf);
  } catch (e) { res.writeHead(404); res.end("Not found"); }
}

process.on("uncaughtException", (e) => { try { console.error("uncaught", e && e.message); } catch (x) {} });
const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
};
function handleRequest(req, res) {
  for (const k in SEC_HEADERS) res.setHeader(k, SEC_HEADERS[k]);
  try { return handleRequest2(req, res); }
  catch (e) { try { if (!res.headersSent) res.writeHead(400); res.end(); } catch (e2) {} }
}
function handleRequest2(req, res) {
  let u;
  try { u = new URL(req.url, "http://localhost"); } catch (e) { res.writeHead(400); return res.end(); }
  if (!cfg.remote && !isPrivateIp(ipOf(req)) && !(cfg.tailscale !== false && isTailscaleIp(ipOf(req))) && u.pathname.indexOf("/api/") === 0) {
    return sendJson(res, 403, { error: "remote_disabled" });
  }

  if (u.pathname.indexOf("/api/") === 0) {
    handleApi(req, res, u.pathname).catch((e) => {
      if (!res.headersSent) sendJson(res, e && (e.code === 413 || e.code === 400) ? e.code : 500, { error: "request failed" });
    });
    return;
  }

  if (req.method !== "GET") { res.writeHead(405); return res.end(); }
  if (u.pathname === "/vendor/xlsx.js") return serveXlsx(res);

  const rel = u.pathname === "/" ? "index.html" : u.pathname === "/favicon.ico" ? "favicon-32.png" : decodeURIComponent(u.pathname).replace(/^\/+/, "");
  if (rel.indexOf("\0") >= 0) { res.writeHead(400); return res.end(); }
  const file = path.normalize(path.join(APP_DIR, rel));
  if (file.indexOf(APP_DIR + path.sep) !== 0 || file === path.join(APP_DIR, "setup.html")) { res.writeHead(403); return res.end(); }
  fs.stat(file, (e0, st) => {
    if (e0 || !st.isFile()) { res.writeHead(404); return res.end("Not found"); }
    const etag = '"' + st.size + "-" + Math.round(st.mtimeMs) + '"';
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, { ETag: etag }); return res.end(); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); return res.end("Not found"); }
      sendRaw(res, 200, buf, { "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream", "Cache-Control": /\.(ttf|mp3|png)$/i.test(file) ? "public, max-age=604800" : "no-cache", ETag: etag });
    });
  });
}

function stopServer() {
  if (server) { try { server.close(); } catch (e) {} server = null; }
}
/* listen address: "" / 0.0.0.0 = every address of this PC; otherwise one dedicated IP of this PC (must exist on a network card) */
function validBind(a) {
  a = String(a || "").trim();
  if (!a || a === "0.0.0.0") return "";
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(a)) return null;
  return ownIps().indexOf(a) >= 0 ? a : null;
}
function bindAddr() { const b = validBind(cfg.bind); return b === null ? "0.0.0.0" : (b || "0.0.0.0"); }
function selfHost() { const b = bindAddr(); return b === "0.0.0.0" ? "127.0.0.1" : b; }
function startServer(port) {
  stopServer();
  return new Promise((resolve, reject) => {
    const s = http.createServer(handleRequest);
    s.once("error", reject);
    s.listen(port, bindAddr(), () => { server = s; resolve(); });
  });
}

function lanAddresses() {
  const out = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((n) => (nets[n] || []).forEach((a) => {
    if (a.family === "IPv4" && !a.internal) out.push(a.address);
  }));
  return out;
}

/* ---------- tray + window ---------- */
function trayImage() {
  const img = nativeImage.createFromPath(path.join(APP_DIR, "icon.png"));
  return img.isEmpty() ? img : img.resize({ width: 16, height: 16 });
}
function showWin() {
  if (!win || win.isDestroyed()) { startHidden = false; boot(); return; }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
function updateTray() {
  if (!tray) return;
  const items = [{ label: "فتح · Open", click: showWin }];
  if (cfg.mode === "server") {
    lanAddresses().forEach((ip) => {
      const url = "http://" + ip + ":" + cfg.port;
      items.push({ label: url + "  (" + "نسخ · Copy" + ")", click: () => clipboard.writeText(url) });
    });
  }
  items.push({ type: "separator" }, { label: "خروج · Exit", click: () => { quitting = true; app.quit(); } });
  tray.setContextMenu(Menu.buildFromTemplate(items));
  tray.setToolTip("Quotation Management" + (cfg.mode === "server" ? " - server :" + cfg.port : ""));
}
function syncTray() {
  const want = !!(cfg.background && cfg.mode);
  if (want && !tray) {
    try { tray = new Tray(trayImage()); tray.on("click", showWin); tray.on("double-click", showWin); } catch (e) { tray = null; }
  } else if (!want && tray) { tray.destroy(); tray = null; }
  updateTray();
}

let netTries = 0;
function createWindow() {
  if (win && !win.isDestroyed()) return win;
  const quiet = !!(startHidden && cfg.mode && cfg.background);   // nothing to show at login: only the tray icon
  win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 900, minHeight: 600,
    autoHideMenuBar: true,
    show: !quiet,
    icon: path.join(APP_DIR, "icon.png"),
    title: "Quotation Management",
    webPreferences: { contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, "preload.js") }
  });
  win.on("close", (e) => {
    // closing the window keeps the server running in the tray; "Exit" in the tray quits for real
    if (!quitting && tray && cfg.background && cfg.mode) { e.preventDefault(); win.hide(); }
  });
  win.on("closed", () => { win = null; });
  // Windows sometimes leaves the page without keyboard focus (after a native dialog, or when started at login): give it back
  win.on("focus", () => { try { win.webContents.focus(); } catch (e) {} });
  win.once("ready-to-show", () => { if (quiet) return; if (!win.isVisible()) win.show(); win.focus(); });
  win.webContents.on("did-finish-load", () => { netTries = 0; try { if (win.isVisible()) { win.focus(); win.webContents.focus(); } } catch (e) {} });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("did-fail-load", (e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3 = aborted by a newer navigation
    if (url && url.indexOf("file:") === 0) return;
    // started with Windows: the network may not be up yet - keep retrying quietly for about a minute before showing an error
    if (cfg.viaService) { try { win.show(); win.loadFile(path.join(APP_DIR, "svcdown.html")); } catch (x) {} return; }
    if (cfg.mode === "terminal" && cfg.host && (netTries = (netTries || 0) + 1) <= 20) { setTimeout(() => { try { if (win && !win.isDestroyed()) win.loadURL("http://" + cfg.host + ":" + cfg.port + "/"); } catch (x) {} }, 3000); return; }
    showSetup(desc + " (" + url + ")");
  });
  return win;
}

function showSetup(error) {
  const w = createWindow();
  w.show();
  w.loadFile(path.join(APP_DIR, "setup.html"), error ? { query: { error } } : undefined);
}

async function bootService() {
  cfg = loadCfg(); cfg.mode = "server";
  try {
    loadState(); loadUsers(); loadActivity();
    try { const sz = (n) => { try { return fs.statSync(path.join(SVC_DIR, n)).size; } catch (e) { return -1; } }; fs.appendFileSync(path.join(SVC_DIR, "service.log"), new Date().toISOString() + " start dir=" + app.getPath("userData") + " data.json=" + sz("data.json") + " users.json=" + sz("users.json") + " users=" + users.length + " rev=" + state.rev + "\n"); } catch (x) {}
    for (let i = 0; ; i++) { try { await startServer(cfg.port); break; } catch (er) { if (i >= 30 || !er || er.code !== "EADDRINUSE") throw er; await new Promise((r) => setTimeout(r, 2000)); } }
  } catch (e) { try { fs.appendFileSync(path.join(SVC_DIR, "service.log"), new Date().toISOString() + " " + (e && e.stack || e) + "\n"); } catch (x) {} app.exit(1); }
}

async function boot() {
  cfg = loadCfg();
  const w = createWindow();
  startHidden = false;
  applyAutostart();
  syncTray();
  if (cfg.mode === "server") {
    try {
      loadState();
      loadUsers();
      loadActivity();
      // right after a restart the port can still be busy for a moment: retry a few times before giving up
      for (let i = 0; ; i++) { try { await startServer(cfg.port); break; } catch (er) { if (i >= 6 || !er || er.code !== "EADDRINUSE") throw er; await new Promise((r) => setTimeout(r, 1500)); } }
      updateTray();
      w.loadURL("http://" + selfHost() + ":" + cfg.port + "/");
    } catch (e) {
      w.show();
      showSetup("Cannot start the server on port " + cfg.port + ": " + e.message);
    }
  } else if (cfg.mode === "terminal" && cfg.host && cfg.viaService) {
    stopServer();
    // the data lives in the Windows service: make sure it is up (try to start it once), otherwise explain instead of showing a blank window
    let st = await svcStatus(cfg.port);
    if (!st) { try { require("child_process").execFile("schtasks.exe", ["/Run", "/TN", SVC_TASK], { windowsHide: true }, () => {}); } catch (e) {} st = await svcWait(cfg.port, 15000); }
    if (st) w.loadURL("http://127.0.0.1:" + cfg.port + "/");
    else { w.show(); w.loadFile(path.join(APP_DIR, "svcdown.html")); }
  } else if (cfg.mode === "terminal" && cfg.host) {
    stopServer();
    w.loadURL("http://" + cfg.host + ":" + cfg.port + "/");
  } else {
    stopServer();
    showSetup();
  }
}

/* ---------- IPC ---------- */
/* IPC is only trusted from our own pages: the local setup file, or (server mode) the page this PC serves to itself */
const fromLocalFile = (e) => {
  const u = String((e.senderFrame && e.senderFrame.url) || "");
  if (u.indexOf("file:") === 0) return true;
  if (cfg.viaService && u.indexOf("http://127.0.0.1:" + cfg.port + "/") === 0) return true;   // the window is a client of the Windows-service server on this same PC
  return cfg.mode === "server" && (u.indexOf("http://127.0.0.1:" + cfg.port + "/") === 0 || u.indexOf("http://" + selfHost() + ":" + cfg.port + "/") === 0);
};

ipcMain.handle("info:get", () => ({
  viaService: !!cfg.viaService, win: process.platform === "win32", mode: cfg.viaService ? "server" : cfg.mode, port: cfg.port, host: cfg.host, background: !!cfg.background, remote: !!cfg.remote, tailscale: cfg.tailscale !== false, tsIps: tailscaleAddresses(), packaged: app.isPackaged,
  ips: (cfg.viaService || bindAddr() === "0.0.0.0") ? lanAddresses() : [bindAddr()], allIps: ownIps().filter((x) => x !== "127.0.0.1"), bind: bindAddr() === "0.0.0.0" ? "" : bindAddr(), dataFile: dataFile(), version: app.getVersion()
}));

ipcMain.handle("cfg:set", async (e, c) => {
  if (!fromLocalFile(e)) return { ok: false };
  const mode = c && c.mode === "terminal" ? "terminal" : "server";
  const port = Math.round(Number(c && c.port));
  if (!(port >= 1 && port <= 65535)) return { ok: false, error: "port" };
  let host = String((c && c.host) || "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/:\d+$/, "");
  if (mode === "terminal" && !host) return { ok: false, error: "host" };
  cfg = Object.assign({}, cfg, { mode, port, host: mode === "terminal" ? host : "" });
  delete cfg.viaService;   // choosing a mode by hand leaves the service mode
  saveCfg(cfg);
  setImmediate(boot);
  return { ok: true };
});

ipcMain.handle("bg:set", (e, on) => {
  cfg.background = !!on;
  saveCfg(cfg);
  applyAutostart();
  syncTray();
  return cfg.background;
});

ipcMain.handle("bind:set", async (e, ip) => {
  if (!fromLocalFile(e)) return { ok: false, error: "denied" };
  const v = validBind(ip);
  if (v === null) return { ok: false, error: "bad_ip" };
  const old = cfg.bind || "";
  cfg.bind = v;
  try { await startServer(cfg.port); }
  catch (err) { cfg.bind = old; try { await startServer(cfg.port); } catch (x) {} return { ok: false, error: String(err.message || err) }; }
  saveCfg(cfg);
  sessions.clear();
  let w = null; try { w = BrowserWindow.getAllWindows()[0]; } catch (x) {}
  if (w) setTimeout(() => { try { w.loadURL("http://" + selfHost() + ":" + cfg.port + "/"); } catch (x) {} }, 150);
  return { ok: true, bind: v };
});

ipcMain.handle("remote:set", (e, on) => {
  if (!fromLocalFile(e)) return !!cfg.remote;
  cfg.remote = !!on;
  saveCfg(cfg);
  if (!cfg.remote) { sessions.forEach((s, t) => { if (!isPrivateIp(s.ip) && !(cfg.tailscale !== false && isTailscaleIp(s.ip))) sessions.delete(t); }); }
  return cfg.remote;
});

ipcMain.handle("backup:dir", async (e) => {
  if (!fromLocalFile(e)) return backupDir();
  const r = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
  if (r.canceled || !r.filePaths[0]) return backupDir();
  cfg.backupDir = r.filePaths[0]; saveCfg(cfg);
  return backupDir();
});
ipcMain.handle("backup:open", (e) => { if (fromLocalFile(e)) { try { fs.mkdirSync(backupDir(), { recursive: true }); shell.openPath(backupDir()); } catch (x) {} } });

ipcMain.handle("ts:set", (e, on) => {
  if (!fromLocalFile(e)) return cfg.tailscale !== false;
  cfg.tailscale = !!on;
  saveCfg(cfg);
  if (!cfg.tailscale && !cfg.remote) sessions.forEach((s, t) => { if (isTailscaleIp(s.ip)) sessions.delete(t); });
  return cfg.tailscale;
});

ipcMain.handle("ip:public", () => new Promise((resolve) => {
  try {
    const r = require("https").get("https://api.ipify.org", { timeout: 6000 }, (res) => {
      let d = ""; res.on("data", (c) => { d += c; if (d.length > 100) res.destroy(); });
      res.on("end", () => resolve(/^[0-9a-fA-F.:]{3,45}$/.test(d.trim()) ? d.trim() : ""));
    });
    r.on("timeout", () => { r.destroy(); resolve(""); });
    r.on("error", () => resolve(""));
  } catch (e) { resolve(""); }
}));

ipcMain.handle("cfg:setup", () => { showSetup(); return true; });

function decodeCsv(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch (e) { return new TextDecoder("windows-1256").decode(buf); } // Arabic Excel "CSV" files
}

ipcMain.handle("excel:pick", async () => {
  const r = await dialog.showOpenDialog(win, {
    properties: ["openFile"],
    filters: [{ name: "Excel / CSV", extensions: ["xlsx", "xls", "xlsm", "csv"] }]
  });
  if (r.canceled || !r.filePaths.length) return null;
  if (!XLSX) return { error: "The 'xlsx' module is not installed. Run npm install." };
  try {
    const f = r.filePaths[0];
    const buf = fs.readFileSync(f);
    const wb = path.extname(f).toLowerCase() === ".csv"
      ? XLSX.read(decodeCsv(buf).replace(/^﻿/, ""), { type: "string" })
      : XLSX.read(buf, { type: "buffer" });
    return {
      name: path.basename(f),
      sheets: wb.SheetNames.map((n) => ({
        name: n,
        rows: XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: "", raw: true, blankrows: false })
      }))
    };
  } catch (e) { return { error: String(e.message || e) }; }
});

let pdfQ = Promise.resolve();
function renderPdf(html) {
  const run = async () => {
    const tmp = path.join(os.tmpdir(), "qm-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + ".html");
    fs.writeFileSync(tmp, String(html), "utf8");
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
    try {
      await w.loadFile(tmp);
      // web fonts (when online) need a moment to arrive before the page is printed
      if (/fonts\.googleapis\.com/.test(String(html))) await new Promise((r) => setTimeout(r, 1800));
      // Page size and margins come from the document's own @page rule (A4, template margin).
      return await w.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
    } finally { w.destroy(); fs.unlink(tmp, () => {}); }
  };
  const p = pdfQ.then(run, run);
  pdfQ = p.catch(() => {});
  return p;
}

ipcMain.handle("pdf:save", async (e, o) => {
  const safe = String((o && o.name) || "quotation").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) + ".pdf";
  const dir = path.join(app.getPath("documents"), "Quotations");
  let target = path.join(dir, safe);
  if (o && o.ask) {
    const r = await dialog.showSaveDialog(win, { defaultPath: target, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
  }
  const pdf = await renderPdf(o.html);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, pdf);
  return target;
});

ipcMain.handle("url:open", async (e, u) => {
  u = String(u || "");
  if (!/^https:\/\/(web\.whatsapp\.com|wa\.me|mail\.google\.com|compose\.mail\.yahoo\.com|outlook\.live\.com)\//.test(u) || u.length > 6000) return false;
  await shell.openExternal(u);
  return true;
});

ipcMain.handle("wa:open", async (e, o) => {
  const phone = String((o && o.phone) || "").replace(/\D/g, "");
  if (!phone) return false;
  if (o && o.app) { await shell.openExternal("whatsapp://send?phone=" + phone + "&text=" + encodeURIComponent(String((o && o.text) || ""))); return true; }
  await shell.openExternal("https://web.whatsapp.com/send/?phone=" + phone + "&text=" + encodeURIComponent(String((o && o.text) || "")));
  return true;
});

ipcMain.handle("mail:open", async (e, o) => {
  const to = String((o && o.to) || "").trim().slice(0, 200);
  const provider = o && o.provider === "yahoo" ? "yahoo" : o && o.provider === "gmail" ? "gmail" : "app";
  const subject = encodeURIComponent(String((o && o.subject) || "").slice(0, 300));
  const body = encodeURIComponent(String((o && o.body) || "").slice(0, 3000));
  const url = provider === "app"
    ? "mailto:" + encodeURIComponent(to).replace(/%40/g, "@") + "?subject=" + subject + "&body=" + body
    : provider === "yahoo"
    ? "https://compose.mail.yahoo.com/?to=" + encodeURIComponent(to) + "&subject=" + subject + "&body=" + body
    : "https://mail.google.com/mail/?view=cm&fs=1&to=" + encodeURIComponent(to) + "&su=" + subject + "&body=" + body;
  await shell.openExternal(url);
  return true;
});

ipcMain.handle("file:show", (e, p) => { if (p) shell.showItemInFolder(String(p)); return true; });

/* put the saved PDF on the Windows clipboard as a file, so Ctrl+V inside a WhatsApp chat attaches it */
ipcMain.handle("file:clip", (e, p) => new Promise((resolve) => {
  try {
    if (!fromLocalFile(e) || process.platform !== "win32" || !p) return resolve(false);
    const f = String(p);
    if (!fs.existsSync(f)) return resolve(false);
    require("child_process").execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Set-Clipboard -LiteralPath '" + f.replace(/'/g, "''") + "'"], { windowsHide: true, timeout: 10000 }, (err) => resolve(!err));
  } catch (x) { resolve(false); }
}));

ipcMain.on("win:refocus", () => { try { if (win && !win.isDestroyed()) { win.blur(); win.focus(); win.webContents.focus(); } } catch (e) {} });

/* ---------- Windows service (server runs at boot, before sign-in) ---------- */
const SVC_FILES = ["config.json", "data.json", "users.json", "activity.json", "failed.json", "backup.key", "backups"];
let svcCopyErr = [];
function copySvcData(from, to) {
  svcCopyErr = [];
  fs.mkdirSync(to, { recursive: true });
  SVC_FILES.forEach((n) => {
    const a = path.join(from, n), b = path.join(to, n);
    if (!fs.existsSync(a)) return;
    try { fs.cpSync(a, b, { recursive: true, force: true }); return; } catch (e) { svcCopyErr.push(n + ": " + (e && e.message || e)); }
    try { if (fs.statSync(a).isFile()) { fs.writeFileSync(b, fs.readFileSync(a)); svcCopyErr.pop(); } } catch (e) { svcCopyErr.push(n + " (retry): " + (e && e.message || e)); }
  });
  if (svcCopyErr.length) { try { fs.appendFileSync(path.join(from === SVC_DIR ? to : from, "svc-copy.log"), new Date().toISOString() + " " + svcCopyErr.join(" | ") + "\n"); } catch (e) {} }
}
const xmlEsc = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/* runs a .cmd file with administrator rights (Windows shows the UAC question); resolves true when it was allowed and finished */
function runElevated(cmdFile) {
  return new Promise((resolve) => {
    const q = String(cmdFile).replace(/'/g, "''");
    require("child_process").execFile("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','\"" + q + "\"' -Verb RunAs -Wait -WindowStyle Hidden"], { windowsHide: true }, (err) => resolve(!err));
  });
}
function svcStatus(port) {   // the service's answer to "is anybody registered?" (null = not reachable)
  return new Promise((resolve) => {
    const rq = http.get({ host: "127.0.0.1", port, path: "/api/auth/status", timeout: 2500 }, (r) => { let b = ""; r.on("data", (d) => { b += d; }); r.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(r.statusCode < 500 ? {} : null); } }); });
    rq.on("error", () => resolve(null)); rq.on("timeout", () => { rq.destroy(); resolve(null); });
  });
}
async function svcWait(port, ms) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const st = await svcStatus(port); if (st) return st; await new Promise((r) => setTimeout(r, 1000)); } return null; }
const jsonRev = (f) => { try { return Number(JSON.parse(fs.readFileSync(f, "utf8")).rev) || 0; } catch (e) { return -1; } };
let svcBusy = false;
ipcMain.handle("svc:retry", (e) => { if (!fromLocalFile(e)) return false; setImmediate(boot); return true; });
ipcMain.handle("svc:local", (e) => {
  if (!fromLocalFile(e)) return false;
  const udir = app.getPath("userData");
  let sc = null; try { sc = JSON.parse(fs.readFileSync(path.join(SVC_DIR, "config.json"), "utf8")); } catch (x) {}
  try {
    if (jsonRev(path.join(SVC_DIR, "data.json")) > jsonRev(path.join(udir, "data.json"))) copySvcData(SVC_DIR, udir);   // only when the service really has newer data
  } catch (x) {}
  cfg = Object.assign({}, loadCfg(), sc || {}, { mode: "server", host: "" });
  delete cfg.viaService;
  saveCfg(cfg); applyAutostart();
  setImmediate(boot);
  return true;
});
/* lets the service open backups that were made with the user's own key (one UAC question) */
ipcMain.handle("svc:fixkey", async (e) => {
  if (!fromLocalFile(e) || !cfg.viaService || process.platform !== "win32") return { ok: false, error: "unsupported" };
  const tmp = os.tmpdir(), kf = path.join(tmp, "qm-keys.json"), cmdFile = path.join(tmp, "qm-key.cmd");
  try {
    fs.writeFileSync(kf, JSON.stringify([backupKey().toString("base64")]), { mode: 0o600 });
    const dst = path.join(SVC_DIR, "backup.keys.json");
    fs.writeFileSync(cmdFile, '@echo off\r\ncopy /Y "' + kf + '" "' + dst + '" >nul\r\nif errorlevel 1 exit /b 1\r\nicacls "' + dst + '" /inheritance:r /grant:r "*S-1-5-18:F" "*S-1-5-32-544:F" >nul\r\ndel /F /Q "' + kf + '" >nul\r\n');
    const ok = await runElevated(cmdFile);
    try { fs.unlinkSync(kf); } catch (x) {}
    return ok && fs.existsSync(dst) ? { ok: true } : { ok: false, error: "uac" };
  } catch (err) { try { fs.unlinkSync(kf); } catch (x) {} return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle("svc:set", async (e, on) => {
  if (!fromLocalFile(e)) return { ok: false, error: "denied" };
  if (process.platform !== "win32" || !app.isPackaged) return { ok: false, error: "unsupported" };
  if (svcBusy) return { ok: false, error: "busy" };
  svcBusy = true;
  const tmp = os.tmpdir(), cmdFile = path.join(tmp, "qm-service.cmd"), xmlFile = path.join(tmp, "qm-service.xml");
  try {
    if (on) {
      if (cfg.viaService) return { ok: true };
      if (cfg.mode !== "server") return { ok: false, error: "need_server" };
      flushState();
      const ud = app.getPath("userData");
      const hadUsers = Array.isArray(users) && users.length > 0;
      try { copySvcData(ud, path.join(ud, "pre-service-" + new Date().toISOString().replace(/[:.]/g, "-"))); } catch (x) {}   // safety copy of the original data, never touched afterwards
      copySvcData(ud, SVC_DIR);
      for (const n of ["data.json", "users.json"]) {
        const a = path.join(ud, n), b = path.join(SVC_DIR, n);
        if (fs.existsSync(a) && (!fs.existsSync(b) || fs.statSync(a).size !== fs.statSync(b).size)) { setImmediate(boot); return { ok: false, error: "copy_" + n + " " + svcCopyErr.join(" | ") }; }
      }
      if (hadUsers && !fs.existsSync(path.join(ud, "data.json"))) { setImmediate(boot); return { ok: false, error: "no_data_file in " + ud }; }
      try { fs.writeFileSync(path.join(SVC_DIR, "backup.key"), JSON.stringify({ v: 1, enc: "plain", k: backupKey().toString("base64") }), { mode: 0o600 }); } catch (x) {}   // the service runs as SYSTEM and cannot open a key that Windows locked to the user
      try { const c = JSON.parse(fs.readFileSync(path.join(SVC_DIR, "config.json"), "utf8")); c.mode = "server"; delete c.viaService; delete c.host; fs.writeFileSync(path.join(SVC_DIR, "config.json"), JSON.stringify(c, null, 2)); } catch (x) {}
      const xml = '<?xml version="1.0" encoding="UTF-16"?>\r\n<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><BootTrigger><Enabled>true</Enabled></BootTrigger><TimeTrigger><StartBoundary>2020-01-01T00:00:00</StartBoundary><Enabled>true</Enabled><Repetition><Interval>PT5M</Interval></Repetition></TimeTrigger></Triggers><Principals><Principal id="Author"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowHardTerminate>true</AllowHardTerminate><StartWhenAvailable>true</StartWhenAvailable><RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable><AllowStartOnDemand>true</AllowStartOnDemand><Enabled>true</Enabled><Hidden>false</Hidden><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>6</Priority><RestartOnFailure><Interval>PT1M</Interval><Count>99</Count></RestartOnFailure></Settings><Actions Context="Author"><Exec><Command>' + xmlEsc(process.execPath) + '</Command><Arguments>--service</Arguments></Exec></Actions></Task>';
      fs.writeFileSync(xmlFile, "\ufeff" + xml, "utf16le");
      fs.writeFileSync(cmdFile, '@echo off\r\nschtasks /Create /TN "' + SVC_TASK + '" /XML "' + xmlFile + '" /F\r\nif errorlevel 1 exit /b 1\r\nicacls "' + SVC_DIR + '" /inheritance:r /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-32-545:(OI)(CI)RX" /T >nul\r\nschtasks /Run /TN "' + SVC_TASK + '"\r\n');
      const port = cfg.port;
      stopServer();
      await new Promise((r) => setTimeout(r, 600));
      const allowed = await runElevated(cmdFile);
      const st = allowed ? await svcWait(port, 25000) : null;
      const up = !!st && !(hadUsers && st.setup);   // the service must see the existing accounts, otherwise it would start empty
      if (!up) {
        fs.writeFileSync(cmdFile, '@echo off\r\nschtasks /End /TN "' + SVC_TASK + '"\r\nschtasks /Delete /TN "' + SVC_TASK + '" /F\r\n');
        if (allowed) await runElevated(cmdFile);
        setImmediate(boot);
        return { ok: false, error: !allowed ? "uac" : st ? "svc_data" : "svc_start" };
      }
      cfg = Object.assign({}, cfg, { mode: "terminal", host: "127.0.0.1", viaService: true, background: true });
      saveCfg(cfg); applyAutostart();
      setImmediate(boot);
      return { ok: true };
    }
    if (!cfg.viaService) return { ok: true };
    fs.writeFileSync(cmdFile, '@echo off\r\nschtasks /End /TN "' + SVC_TASK + '"\r\nschtasks /Delete /TN "' + SVC_TASK + '" /F\r\n');
    const allowed = await runElevated(cmdFile);
    if (!allowed) return { ok: false, error: "uac" };
    await new Promise((r) => setTimeout(r, 1500));
    let sc = null; try { sc = JSON.parse(fs.readFileSync(path.join(SVC_DIR, "config.json"), "utf8")); } catch (x) {}
    const udir = app.getPath("userData");
    if (jsonRev(path.join(SVC_DIR, "data.json")) >= jsonRev(path.join(udir, "data.json"))) {   // never replace the PC's own data with an older / empty copy
      copySvcData(SVC_DIR, udir);
    } else {
      ["backup.key", "backups"].forEach((n) => { try { const a = path.join(SVC_DIR, n); if (fs.existsSync(a)) fs.cpSync(a, path.join(udir, n), { recursive: true, force: true }); } catch (x) {} });
    }
    cfg = Object.assign({}, loadCfg(), sc || {}, { mode: "server", host: "", viaService: false });
    delete cfg.viaService;
    saveCfg(cfg); applyAutostart();
    setImmediate(boot);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  } finally { svcBusy = false; }
});

/* ---------- lifecycle ---------- */
app.on("second-instance", () => { try { showWin(); if (win && !win.isDestroyed()) { win.setAlwaysOnTop(true); win.focus(); setTimeout(() => { try { win.setAlwaysOnTop(false); } catch (e) {} }, 400); } } catch (e) {} });
if (GOT_LOCK) process.on("exit", () => { try { flushState(); } catch (e) {} });
app.on("before-quit", () => { quitting = true; try { flushState(); } catch (e) {} });

if (GOT_LOCK) app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  if (SERVICE) { bootService(); return; }
  boot();
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) boot(); });
});

app.on("window-all-closed", () => {
  if (SERVICE) return;   // the headless service has no windows (only a hidden PDF one that comes and goes)
  // with the tray active the window is only hidden, so this fires when we really are done
  stopServer();
  if (process.platform !== "darwin") app.quit();
});
