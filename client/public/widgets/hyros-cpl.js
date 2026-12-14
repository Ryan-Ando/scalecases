// Scale Cases - Hyros CPL by state, as an iOS home-screen widget (Scriptable app).
//
// Install once on the phone:
//   1. Install "Scriptable" from the App Store (free).
//   2. In Scriptable, tap + and paste the contents of
//      https://scalecases-client.onrender.com/widgets/install.js, then run it. It downloads this
//      file as a script named "Hyros CPL" and keeps it up to date every time you open it.
//   3. Run "Hyros CPL" once from inside Scriptable: it asks for the site password, logs in, and
//      keeps only the login token in the iOS Keychain.
//   4. Add a Scriptable widget to the home screen (small, medium or large), long-press it,
//      Edit Widget, Script = "Hyros CPL".
//
// Data: GET /api/mva/hyros-state-cpl on the Scale Cases server. Hyros ad spend divided by Hyros
// Last Click custom leads, grouped by the campaign's state token. Two windows: today (Pacific)
// and the last 5 Pacific days including today. The server rebuilds the report when it is older
// than 10 minutes, so the widget never calls Hyros itself.

const SERVER = 'https://scalecases-server.onrender.com';
const SITE = 'https://scalecases-client.onrender.com/#mva-ads-bot';
const SOURCE = 'https://scalecases-client.onrender.com/widgets/hyros-cpl.js';
const TOKEN_KEY = 'scalecases.token';
const SCRIPT_NAME = 'Hyros CPL';

const C = {
  bg: new Color('#0f1117'), text: new Color('#e6e8ee'), muted: new Color('#8a93a6'),
  good: new Color('#82d9a2'), bad: new Color('#fb9292'), warn: new Color('#f59e0b'), line: new Color('#2a2f3a'),
};

function money(value) {
  if (value == null || !isFinite(Number(value))) return '—';
  return '$' + Math.round(Number(value)).toLocaleString('en-US');
}

function cplColor(cell, goal) {
  if (!cell || !cell.leads) return cell && cell.spend > 0 ? C.warn : C.muted;
  if (goal == null) return C.text;
  return cell.cpl <= goal ? C.good : C.bad;
}

function timePT(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', minute: '2-digit' }).format(d) + ' PT';
}

async function login() {
  const alert = new Alert();
  alert.title = 'Scale Cases login';
  alert.message = 'Enter the site password. Only the login token is stored, in the iOS Keychain.';
  alert.addSecureTextField('Password');
  alert.addAction('Log in');
  alert.addCancelAction('Cancel');
  if ((await alert.present()) < 0) return null;
  const req = new Request(SERVER + '/api/auth/login');
  req.method = 'POST';
  req.headers = { 'Content-Type': 'application/json' };
  req.body = JSON.stringify({ password: alert.textFieldValue(0) });
  const body = await req.loadJSON();
  if (!body || !body.token) throw new Error(body && body.error ? body.error : 'Login failed');
  Keychain.set(TOKEN_KEY, body.token);
  return body.token;
}

async function fetchDoc(token) {
  const req = new Request(SERVER + '/api/mva/hyros-state-cpl');
  req.headers = token ? { Authorization: 'Bearer ' + token } : {};
  req.timeoutInterval = 25;
  const body = await req.loadJSON();
  if (body && body.login) throw Object.assign(new Error('Not logged in'), { login: true });
  return body;
}

async function selfUpdate() {
  try {
    const code = await new Request(SOURCE).loadString();
    if (!code || !code.includes('hyros-state-cpl')) return false;
    const fm = FileManager.iCloud();
    const file = fm.joinPath(fm.documentsDirectory(), SCRIPT_NAME + '.js');
    if (fm.fileExists(file) && fm.readString(file) === code) return false;
    fm.writeString(file, code);
    return true;
  } catch (e) {
    return false;
  }
}

function header(widget, doc) {
  const top = widget.addStack();
  top.centerAlignContent();
  const title = top.addText('Hyros CPL');
  title.font = Font.boldSystemFont(13);
  title.textColor = C.text;
  top.addSpacer();
  const when = top.addText(doc && doc.generatedAt ? timePT(doc.generatedAt) : '');
  when.font = Font.systemFont(10);
  when.textColor = C.muted;
  widget.addSpacer(4);
}

function columns(widget, large) {
  const row = widget.addStack();
  const cells = large ? ['', 'Today', 'leads', '5 days', 'leads'] : ['', 'Today', '5 days'];
  cells.forEach((label, i) => {
    const t = row.addText(label);
    t.font = Font.systemFont(9);
    t.textColor = C.muted;
    if (i === 0) { t.lineLimit = 1; row.addSpacer(); } else { row.addSpacer(large ? 8 : 14); }
  });
  widget.addSpacer(2);
}

function line(widget, label, d1, d5, goal, size, bold) {
  const row = widget.addStack();
  row.centerAlignContent();
  const name = row.addText(label);
  name.font = bold ? Font.boldSystemFont(size) : Font.systemFont(size);
  name.textColor = C.text;
  name.lineLimit = 1;
  row.addSpacer();
  for (const cell of [d1, d5]) {
    const cpl = row.addText(money(cell && cell.cpl));
    cpl.font = Font.boldSystemFont(size);
    cpl.textColor = cplColor(cell, goal);
    const n = row.addText(' ' + (cell ? cell.leads : 0));
    n.font = Font.systemFont(size - 3);
    n.textColor = C.muted;
    if (cell === d1) row.addSpacer(12);
  }
  widget.addSpacer(3);
}

function largeLine(widget, label, d1, d5, goal, bold) {
  const row = widget.addStack();
  row.centerAlignContent();
  const name = row.addText(label);
  name.font = bold ? Font.boldSystemFont(12) : Font.systemFont(12);
  name.textColor = C.text;
  row.addSpacer();
  for (const cell of [d1, d5]) {
    const cpl = row.addText(money(cell && cell.cpl));
    cpl.font = Font.boldSystemFont(12);
    cpl.textColor = cplColor(cell, goal);
    row.addSpacer(6);
    const detail = row.addText((cell ? cell.leads : 0) + ' / ' + money(cell && cell.spend));
    detail.font = Font.systemFont(10);
    detail.textColor = C.muted;
    if (cell === d1) row.addSpacer(10);
  }
  widget.addSpacer(3);
}

function build(doc, family, problem) {
  const widget = new ListWidget();
  widget.backgroundColor = C.bg;
  widget.url = SITE;
  widget.setPadding(12, 12, 10, 12);
  widget.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  header(widget, doc);
  if (problem) {
    const t = widget.addText(problem);
    t.font = Font.systemFont(11);
    t.textColor = C.bad;
    return widget;
  }
  const states = (doc.states || []).filter(r => (r.d5 && (r.d5.spend > 0 || r.d5.leads > 0)) || (r.d1 && (r.d1.spend > 0 || r.d1.leads > 0)));
  const goals = doc.goals || {};
  if (family === 'small') {
    line(widget, 'All', doc.all && doc.all.d1, doc.all && doc.all.d5, null, 13, true);
    for (const r of states.slice(0, 3)) line(widget, r.state, r.d1, r.d5, goals[r.state], 11, false);
  } else if (family === 'large') {
    columns(widget, true);
    for (const r of states.slice(0, 9)) largeLine(widget, r.state, r.d1, r.d5, goals[r.state], false);
    widget.addSpacer(2);
    largeLine(widget, 'All states', doc.all && doc.all.d1, doc.all && doc.all.d5, null, true);
  } else {
    columns(widget, false);
    for (const r of states.slice(0, 4)) line(widget, r.state, r.d1, r.d5, goals[r.state], 12, false);
    line(widget, 'All', doc.all && doc.all.d1, doc.all && doc.all.d5, null, 12, true);
  }
  widget.addSpacer();
  const note = widget.addText(
    doc.spendAvailable === false ? 'Hyros returned no spend field'
      : doc.lastError ? 'Last refresh failed; showing last good data'
        : 'Hyros spend / Hyros leads, Pacific days');
  note.font = Font.systemFont(8);
  note.textColor = doc.spendAvailable === false || doc.lastError ? C.warn : C.muted;
  return widget;
}

async function main() {
  const family = config.widgetFamily || 'medium';
  let token = Keychain.contains(TOKEN_KEY) ? Keychain.get(TOKEN_KEY) : null;
  let doc = null;
  let problem = null;
  if (!config.runsInWidget) {
    if (await selfUpdate()) {
      const a = new Alert();
      a.title = 'Hyros CPL updated';
      a.message = 'The script was refreshed from the site. Run it again to log in or preview.';
      a.addAction('OK');
      await a.present();
      return;
    }
    if (!token) token = await login();
  }
  try {
    if (!token) throw Object.assign(new Error('Not logged in'), { login: true });
    doc = await fetchDoc(token);
    if (!doc || !doc.generatedAt) problem = doc && doc.lastError ? 'Report failed: ' + doc.lastError : 'No report yet. Try again in a minute.';
  } catch (e) {
    if (e.login) {
      if (Keychain.contains(TOKEN_KEY)) Keychain.remove(TOKEN_KEY);
      problem = 'Not logged in. Open Scriptable and run Hyros CPL.';
      if (!config.runsInWidget) {
        token = await login();
        if (token) { doc = await fetchDoc(token); problem = doc && doc.generatedAt ? null : 'No report yet. Try again in a minute.'; }
      }
    } else {
      problem = 'Could not reach the server: ' + (e.message || e);
    }
  }
  const widget = build(doc, family, problem);
  if (config.runsInWidget) Script.setWidget(widget);
  else await widget.presentMedium();
  Script.complete();
}

await main();
