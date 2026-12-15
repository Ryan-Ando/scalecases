// Scale Cases - Campaigns, as an iOS home-screen widget (Scriptable app).
//
// On the home screen: a grid of campaigns with 3-day and 5-day CPL and leads (large widgets add
// 30 days). Tap the widget to open the full view inside Scriptable: tap any campaign to expand it
// and see spend, leads, CPL and Meta leads for 3, 5 and 30 days, its ad sets and ads, and an
// On/Off switch for the campaign, each ad set and each ad. Off = PAUSED in Meta Ads Manager.
//
// Install once on the phone:
//   1. Install "Scriptable" from the App Store (free).
//   2. In Scriptable, tap + and paste the contents of
//      https://scalecases-client.onrender.com/widgets/install-campaigns.js, then run it. It
//      downloads this file as a script named "Campaigns"; the script refreshes itself from the
//      site each time it opens.
//   3. Run "Campaigns" once from inside Scriptable: it asks for the site password and keeps only
//      the login token in the iOS Keychain (shared with the Hyros CPL widget).
//   4. Add a Scriptable widget to the home screen (small, medium or large), long-press it,
//      Edit Widget, Script = "Campaigns".
//
// Data: GET /api/campaigns/grid on the Scale Cases server, built from the MVA dashboard the server
// rebuilds every two hours (Meta spend, all statuses; Hyros Last Click leads; Pacific days ending
// today). Refresh in the full view starts a rebuild now (POST /api/mva/refresh, live Meta + Hyros
// calls, about a minute, one per 2 minutes) and waits for it. Switches: POST /api/campaigns/status, which sets the status in Meta with the write
// token and shows the change at once; the next dashboard rebuild confirms it.

const SERVER = 'https://scalecases-server.onrender.com';
const SITE = 'https://scalecases-client.onrender.com/#mva-ads-bot';
const SOURCE = 'https://scalecases-client.onrender.com/widgets/campaigns.js';
const TOKEN_KEY = 'scalecases.token';
const SCRIPT_NAME = 'Campaigns';
const OPEN_URL = 'scriptable:///run?scriptName=' + encodeURIComponent(SCRIPT_NAME);

const C = {
  bg: new Color('#0f1117'), text: new Color('#e6e8ee'), muted: new Color('#8a93a6'),
  good: new Color('#82d9a2'), bad: new Color('#fb9292'), warn: new Color('#f59e0b'), off: new Color('#5b6270'),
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

function statusColor(status) {
  if (status === 'ACTIVE') return C.good;
  if (/PAUSED/.test(status || '')) return C.bad;
  return C.off;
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

async function api(token, path, method, payload) {
  const req = new Request(SERVER + path);
  req.method = method || 'GET';
  req.headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  if (payload) req.body = JSON.stringify(payload);
  req.timeoutInterval = 30;
  const body = await req.loadJSON();
  if (body && body.login) throw Object.assign(new Error('Not logged in'), { login: true });
  return body;
}

const fetchGrid = token => api(token, '/api/campaigns/grid');

// Status code + body, for the rebuild endpoint's 202 / 409 / 429 answers.
async function apiRaw(token, path, method) {
  const req = new Request(SERVER + path);
  req.method = method || 'GET';
  req.headers = { Authorization: 'Bearer ' + token };
  req.timeoutInterval = 30;
  const body = await req.loadJSON();
  if (body && body.login) throw Object.assign(new Error('Not logged in'), { login: true });
  return { status: req.response ? req.response.statusCode : 200, body };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// POST /api/mva/refresh rebuilds the dashboard with live Meta + Hyros calls (the Mva tab's
// "Refresh data"). One run at a time, one manual start per 2 minutes. Waits for it to finish.
async function rebuild(token, say) {
  const started = await apiRaw(token, '/api/mva/refresh', 'POST');
  if (started.status === 429) {
    const wait = started.body && started.body.retryAfterSeconds;
    await say('Rebuilt less than 2 minutes ago' + (wait ? ', try again in ' + wait + ' s' : '') + '. Showing the latest.');
    return 'cooldown';
  }
  if (started.status !== 202 && started.status !== 409) throw new Error('Rebuild refused (' + started.status + ')');
  const t0 = Date.now();
  for (let i = 0; i < 72; i++) {
    await sleep(5000);
    const st = await apiRaw(token, '/api/mva/status');
    const b = st.body || {};
    if (!b.running && b.finishedAt && Date.parse(b.finishedAt) >= t0 - 60000) {
      if (b.lastError) throw new Error('Rebuild failed: ' + b.lastError);
      return 'done';
    }
    if (!b.running && !b.finishedAt) return 'done';
    await say('Pulling fresh numbers… ' + Math.round((Date.now() - t0) / 1000) + ' s');
  }
  throw new Error('Still rebuilding after 6 minutes; pull to refresh later');
}

// Quiet self-update: the new code runs next time this script opens.
async function selfUpdate() {
  try {
    const code = await new Request(SOURCE).loadString();
    if (!code || !code.includes('/api/campaigns/grid')) return;
    const fm = FileManager.iCloud();
    const file = fm.joinPath(fm.documentsDirectory(), SCRIPT_NAME + '.js');
    if (fm.fileExists(file) && fm.readString(file) === code) return;
    fm.writeString(file, code);
  } catch (e) { /* offline is fine */ }
}

// ── Home-screen widget ───────────────────────────────────────────────────────

function shortName(name) {
  return String(name || '').replace(/\s*[-–—|]\s*/g, ' · ').trim();
}

function header(widget, doc) {
  const top = widget.addStack();
  top.centerAlignContent();
  const title = top.addText('Campaigns');
  title.font = Font.boldSystemFont(13);
  title.textColor = C.text;
  top.addSpacer();
  const when = top.addText(doc && doc.generatedAt ? timePT(doc.generatedAt) : '');
  when.font = Font.systemFont(10);
  when.textColor = C.muted;
  widget.addSpacer(4);
}

function columns(widget, keys, labels) {
  const row = widget.addStack();
  const lead = row.addText('');
  lead.font = Font.systemFont(9);
  row.addSpacer();
  keys.forEach((k, i) => {
    const t = row.addText(labels[i]);
    t.font = Font.systemFont(9);
    t.textColor = C.muted;
    if (i < keys.length - 1) row.addSpacer(14);
  });
  widget.addSpacer(2);
}

function line(widget, c, keys, size) {
  const row = widget.addStack();
  row.centerAlignContent();
  const dot = row.addText('● ');
  dot.font = Font.systemFont(size - 3);
  dot.textColor = statusColor(c.status);
  const name = row.addText(shortName(c.name));
  name.font = Font.systemFont(size);
  name.textColor = c.status === 'ACTIVE' ? C.text : C.muted;
  name.lineLimit = 1;
  name.minimumScaleFactor = 0.7;
  row.addSpacer();
  keys.forEach((k, i) => {
    const cell = c[k];
    const cpl = row.addText(money(cell && cell.cpl));
    cpl.font = Font.boldSystemFont(size);
    cpl.textColor = cplColor(cell, c.goal);
    const n = row.addText(' ' + (cell ? cell.leads : 0));
    n.font = Font.systemFont(size - 3);
    n.textColor = C.muted;
    if (i < keys.length - 1) row.addSpacer(10);
  });
  widget.addSpacer(3);
}

function build(doc, family, problem) {
  const widget = new ListWidget();
  widget.backgroundColor = C.bg;
  widget.url = OPEN_URL;
  widget.setPadding(12, 12, 10, 12);
  widget.refreshAfterDate = new Date(Date.now() + 15 * 60 * 1000);
  header(widget, doc);
  if (problem) {
    const t = widget.addText(problem);
    t.font = Font.systemFont(11);
    t.textColor = C.bad;
    return widget;
  }
  const campaigns = doc.campaigns || [];
  const on = campaigns.filter(c => c.status === 'ACTIVE').length;
  if (family === 'small') {
    for (const c of campaigns.slice(0, 4)) line(widget, c, ['d3'], 11);
  } else if (family === 'large' || family === 'extraLarge') {
    columns(widget, ['d3', 'd5', 'd30'], ['3d', '5d', '30d']);
    for (const c of campaigns.slice(0, 12)) line(widget, c, ['d3', 'd5', 'd30'], 11);
  } else {
    columns(widget, ['d3', 'd5'], ['3 days', '5 days']);
    for (const c of campaigns.slice(0, 5)) line(widget, c, ['d3', 'd5'], 11);
  }
  widget.addSpacer();
  const note = widget.addText(on + ' on · ' + (campaigns.length - on) + ' off · CPL and leads, tap to manage');
  note.font = Font.systemFont(8);
  note.textColor = C.muted;
  return widget;
}

// ── Full view (inside Scriptable): expandable cards and On/Off switches ──────

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
<style>
:root{--bg:#0f1117;--card:#171a23;--card2:#1e222d;--line:#2a2f3a;--text:#e6e8ee;--muted:#8a93a6;--good:#82d9a2;--bad:#fb9292;--warn:#f59e0b;--off:#5b6270;--accent:#6ea8fe}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg);color:var(--text);font:15px -apple-system,system-ui,sans-serif;padding:env(safe-area-inset-top) 0 calc(env(safe-area-inset-bottom) + 24px)}
.top{position:sticky;top:0;background:rgba(15,17,23,.96);backdrop-filter:blur(8px);padding:12px 14px 8px;border-bottom:1px solid var(--line);z-index:2}
.top h1{margin:0;font-size:19px;display:flex;align-items:center;gap:8px}
.top .sub{color:var(--muted);font-size:12px;margin-top:3px}
.top .tools{display:flex;gap:8px;margin-top:9px}
.chip{border:1px solid var(--line);background:var(--card);color:var(--text);border-radius:999px;padding:6px 12px;font-size:13px}
.chip.on{background:#2a3550;border-color:#3b4c75}
.chip.ghost{margin-left:auto;color:var(--accent)}
.list{padding:10px 10px 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;margin-bottom:10px;overflow:hidden}
.head{display:flex;align-items:center;gap:10px;padding:12px 12px}
.dot{width:9px;height:9px;border-radius:50%;flex:none}
.name{flex:1;min-width:0;font-weight:600;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.name small{display:block;color:var(--muted);font-weight:400;font-size:11px;margin-top:2px}
.kpi{text-align:right;flex:none}
.kpi b{display:block;font-size:17px}
.kpi span{color:var(--muted);font-size:11px}
.chev{color:var(--muted);font-size:12px;flex:none}
.body{display:none;border-top:1px solid var(--line);padding:10px 12px 12px}
.card.open .body{display:block}
table{width:100%;border-collapse:collapse;font-size:13px}
th{color:var(--muted);font-weight:500;text-align:right;padding:4px 0 6px;font-size:11px}
th:first-child,td:first-child{text-align:left}
td{text-align:right;padding:5px 0;border-top:1px solid var(--line)}
td b{font-weight:600}
.row{display:flex;align-items:center;gap:10px;padding:9px 0;border-top:1px solid var(--line)}
.row .name{font-weight:500;font-size:14px}
.row.ad{padding-left:14px}
.row.ad .name{font-size:13px}
.sw{flex:none;width:52px;height:30px;border-radius:15px;background:var(--off);position:relative;transition:background .15s}
.sw::after{content:'';position:absolute;top:3px;left:3px;width:24px;height:24px;border-radius:50%;background:#fff;transition:left .15s}
.sw.on{background:#34c759}.sw.on::after{left:25px}
.sw.dim{opacity:.35}
.sw.busy{opacity:.5}
.section{display:flex;align-items:center;justify-content:space-between;margin-top:12px;color:var(--muted);font-size:11px;text-transform:uppercase;letter-spacing:.04em}
.meta{color:var(--muted);font-size:12px;margin-top:8px;line-height:1.4}
.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}.muted{color:var(--muted)}
.empty{color:var(--muted);text-align:center;padding:40px 20px;line-height:1.5}
.toast{position:fixed;left:12px;right:12px;bottom:calc(env(safe-area-inset-bottom) + 14px);background:#262b38;border:1px solid var(--line);color:var(--text);padding:11px 14px;border-radius:12px;font-size:13px;opacity:0;transform:translateY(8px);transition:all .2s;z-index:5;pointer-events:none}
.toast.show{opacity:1;transform:none}
.sheet{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:flex-end;z-index:6}
.sheet.show{display:flex}
.sheet .box{background:var(--card2);width:100%;border-radius:18px 18px 0 0;padding:18px 16px calc(env(safe-area-inset-bottom) + 18px)}
.sheet h2{margin:0 0 6px;font-size:17px}
.sheet p{margin:0 0 14px;color:var(--muted);font-size:13px;line-height:1.45}
.sheet .btns{display:flex;gap:10px}
.sheet button{flex:1;border:0;border-radius:12px;padding:13px;font-size:15px;font-weight:600;color:#fff;background:#3a4152}
.sheet button.danger{background:#d9534f}.sheet button.go{background:#34c759}
</style></head><body>
<div class="top">
  <h1>Campaigns <span id="count" class="muted" style="font-size:12px;font-weight:400"></span></h1>
  <div class="sub" id="sub">Loading…</div>
  <div class="tools">
    <span class="chip on" data-f="all">All</span><span class="chip" data-f="on">On</span><span class="chip" data-f="off">Off</span>
    <span class="chip ghost" id="refresh">Refresh</span>
  </div>
</div>
<div class="list" id="list"><div class="empty">Loading…</div></div>
<div class="toast" id="toast"></div>
<div class="sheet" id="sheet"><div class="box"><h2 id="sh-title"></h2><p id="sh-text"></p><div class="btns"><button id="sh-cancel">Cancel</button><button id="sh-ok"></button></div></div></div>
<script>
var pending=[],waiter=null,DOC=null,FILTER='all',OPEN={},SETS={},BUSY={};
function send(m){if(waiter){var w=waiter;waiter=null;w(m);}else pending.push(m);}
function __wait(done){if(pending.length)done(pending.shift());else waiter=done;}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function money(v){return v==null||!isFinite(Number(v))?'—':'$'+Math.round(Number(v)).toLocaleString('en-US');}
function cplClass(cell,goal){if(!cell||!cell.leads)return cell&&cell.spend>0?'warn':'muted';if(goal==null)return '';return cell.cpl<=goal?'good':'bad';}
function dotColor(s){return s==='ACTIVE'?'var(--good)':/PAUSED/.test(s||'')?'var(--bad)':'var(--off)';}
function statusLabel(s){return s==='ACTIVE'?'On':s==='PAUSED'?'Off':s==='CAMPAIGN_PAUSED'?'Campaign off':s==='ADSET_PAUSED'?'Ad set off':s==='OFF'?'Off':s||'';}
function when(iso){var d=new Date(iso);if(isNaN(d))return '';return new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(d)+' PT';}
function progress(t){document.getElementById('sub').textContent=t;}
function toast(t){var el=document.getElementById('toast');el.textContent=t;el.classList.add('show');clearTimeout(el._t);el._t=setTimeout(function(){el.classList.remove('show');},2600);}
function sw(id,level,status,name){
  var on=status==='ACTIVE',locked=status==='CAMPAIGN_PAUSED'||status==='ADSET_PAUSED';
  return '<div class="sw '+(on?'on':'')+(locked?' dim':'')+(BUSY[id]?' busy':'')+'" data-id="'+esc(id)+'" data-level="'+level+'" data-status="'+esc(status)+'" data-name="'+esc(name)+'" '+(locked?'data-locked="1"':'')+'></div>';
}
function table(c,goal){
  var keys=[['d3','3 days'],['d5','5 days'],['d30','30 days']];
  var h='<table><tr><th>Window</th><th>Spend</th><th>Leads</th><th>CPL</th><th>Meta</th></tr>';
  keys.forEach(function(k){var w=c[k[0]]||{};h+='<tr><td>'+k[1]+'</td><td>'+money(w.spend)+'</td><td>'+(w.leads||0)+'</td><td class="'+cplClass(w,goal)+'"><b>'+money(w.cpl)+'</b></td><td class="muted">'+(w.metaLeads||0)+'</td></tr>';});
  return h+'</table>';
}
function render(doc){
  DOC=doc;
  var list=document.getElementById('list'),cs=(doc&&doc.campaigns)||[];
  var on=cs.filter(function(c){return c.status==='ACTIVE';}).length;
  document.getElementById('count').textContent=cs.length?on+' on · '+(cs.length-on)+' off':'';
  document.getElementById('sub').textContent=doc&&doc.generatedAt?'Updated '+when(doc.generatedAt)+(doc.pending?' · '+doc.pending+' change'+(doc.pending>1?'s':'')+' waiting for the next rebuild':''):(doc&&doc.note)||'No data';
  var shown=cs.filter(function(c){return FILTER==='all'||(FILTER==='on'?c.status==='ACTIVE':c.status!=='ACTIVE');});
  if(!shown.length){list.innerHTML='<div class="empty">'+esc(doc&&!doc.ok?doc.note:'Nothing here.')+'</div>';return;}
  list.innerHTML=shown.map(function(c){
    var w3=c.d3||{},open=OPEN[c.id]?' open':'';
    var h='<div class="card'+open+'" id="c-'+esc(c.id)+'"><div class="head" data-toggle="'+esc(c.id)+'">';
    h+='<span class="dot" style="background:'+dotColor(c.status)+'"></span>';
    h+='<div class="name">'+esc(c.name)+'<small>'+esc(statusLabel(c.status))+(c.dailyBudget!=null?' · '+money(c.dailyBudget)+'/day'+(c.cbo?' CBO':''):'')+(c.goal!=null?' · goal '+money(c.goal):'')+'</small></div>';
    h+='<div class="kpi"><b class="'+cplClass(w3,c.goal)+'">'+money(w3.cpl)+'</b><span>'+(w3.leads||0)+' leads · '+money(w3.spend)+' · 3d</span></div><span class="chev">'+(OPEN[c.id]?'▲':'▼')+'</span></div>';
    h+='<div class="body">'+table(c,c.goal);
    h+='<div class="row"><span class="name">Campaign</span>'+sw(c.id,'campaign',c.status,c.name)+'</div>';
    if(c.status==='OFF'&&!c.adsets.length)h+='<div class="meta">No active ad sets. Turning the campaign on resumes it in Meta; ad sets that were paused one by one stay paused until turned on in Ads Manager.</div>';
    if(c.adsets.length){
      h+='<div class="section"><span>Ad sets · ads</span><span>'+c.adsets.length+'</span></div>';
      c.adsets.forEach(function(s){
        var open2=SETS[s.id],sw3=s.d3||{};
        h+='<div class="row" data-set="'+esc(s.id)+'"><div class="name">'+esc(s.name)+'<small>'+esc(statusLabel(s.status))+(s.dailyBudget!=null?' · '+money(s.dailyBudget)+'/day':'')+' · 3d '+money(sw3.cpl)+' CPL, '+(sw3.leads||0)+' leads, '+money(sw3.spend)+(s.ads.length?' · '+s.ads.length+' ad'+(s.ads.length>1?'s':'')+(open2?' ▲':' ▼'):'')+'</small></div>'+sw(s.id,'adset',s.status,s.name)+'</div>';
        if(open2)s.ads.forEach(function(a){var a3=a.d3||{};h+='<div class="row ad"><div class="name">'+esc(a.name)+'<small>'+esc(statusLabel(a.status))+' · 3d '+money(a3.cpl)+' CPL, '+(a3.leads||0)+' leads, '+money(a3.spend)+' · 30d '+money((a.d30||{}).cpl)+' CPL, '+((a.d30||{}).leads||0)+' leads</small></div>'+sw(a.id,'ad',a.status,a.name)+'</div>';});
      });
    }
    h+='<div class="meta">'+esc(doc.note||'')+'</div></div></div>';
    return h;
  }).join('');
}
function confirmSwitch(el){
  if(el.dataset.locked){toast(el.dataset.status==='CAMPAIGN_PAUSED'?'Turn the campaign on first.':'Turn the ad set on first.');return;}
  if(BUSY[el.dataset.id])return;
  var turnOn=el.dataset.status!=='ACTIVE',level=el.dataset.level,name=el.dataset.name;
  var sheet=document.getElementById('sheet');
  document.getElementById('sh-title').textContent=(turnOn?'Turn on ':'Turn off ')+level.replace('adset','ad set')+'?';
  document.getElementById('sh-text').textContent=name+(turnOn?' will be set to ACTIVE in Meta Ads Manager.':' will be PAUSED in Meta Ads Manager'+(level==='campaign'?', with every ad set and ad in it.':level==='adset'?', with every ad in it.':'.'));
  var ok=document.getElementById('sh-ok');ok.textContent=turnOn?'Turn on':'Turn off';ok.className=turnOn?'go':'danger';
  ok.onclick=function(){sheet.classList.remove('show');BUSY[el.dataset.id]=1;el.classList.add('busy');send({type:'status',id:el.dataset.id,level:level,status:turnOn?'ACTIVE':'PAUSED',name:name});};
  document.getElementById('sh-cancel').onclick=function(){sheet.classList.remove('show');};
  sheet.classList.add('show');
}
function done(id,ok,message,doc){delete BUSY[id];if(doc)render(doc);else render(DOC);toast(message);}
document.addEventListener('click',function(e){
  var t=e.target;
  var s=t.closest&&t.closest('.sw');if(s){e.stopPropagation();confirmSwitch(s);return;}
  var set=t.closest&&t.closest('[data-set]');if(set){SETS[set.dataset.set]=!SETS[set.dataset.set];render(DOC);return;}
  var head=t.closest&&t.closest('[data-toggle]');if(head){OPEN[head.dataset.toggle]=!OPEN[head.dataset.toggle];render(DOC);return;}
  var chip=t.closest&&t.closest('.chip[data-f]');if(chip){FILTER=chip.dataset.f;document.querySelectorAll('.chip[data-f]').forEach(function(c){c.classList.toggle('on',c===chip);});render(DOC);return;}
  if(t.id==='refresh'){progress('Asking the server to pull fresh Meta and Hyros numbers…');send({type:'rebuild'});}
});
</script></body></html>`;

async function fullView(token, doc) {
  const wv = new WebView();
  await wv.loadHTML(PAGE);
  await wv.evaluateJavaScript('render(' + JSON.stringify(doc) + ')');
  let closed = false;
  const shown = wv.present(true).then(() => { closed = true; return { type: 'closed' }; });
  while (!closed) {
    const msg = await Promise.race([wv.evaluateJavaScript('__wait(completion)', true), shown]);
    if (!msg || msg.type === 'closed') break;
    try {
      if (msg.type === 'refresh') {
        const fresh = await fetchGrid(token);
        await wv.evaluateJavaScript('render(' + JSON.stringify(fresh) + ')');
      } else if (msg.type === 'rebuild') {
        const say = text => wv.evaluateJavaScript('progress(' + JSON.stringify(text) + ')');
        let outcome = 'done';
        try { outcome = await rebuild(token, say); }
        catch (e) { if (closed) break; await wv.evaluateJavaScript('toast(' + JSON.stringify(String(e.message || e)) + ')'); }
        const fresh = await fetchGrid(token);
        await wv.evaluateJavaScript('render(' + JSON.stringify(fresh) + ')');
        if (outcome === 'done') await wv.evaluateJavaScript('toast("Fresh numbers pulled")');
      } else if (msg.type === 'status') {
        const result = await api(token, '/api/campaigns/status', 'POST', { id: msg.id, level: msg.level, status: msg.status });
        if (!result || !result.ok) throw new Error((result && result.error) || 'Meta refused the change');
        const fresh = await fetchGrid(token);
        const verb = msg.status === 'ACTIVE' ? 'On' : 'Off';
        await wv.evaluateJavaScript('done(' + JSON.stringify(msg.id) + ',true,' + JSON.stringify(verb + ': ' + msg.name) + ',' + JSON.stringify(fresh) + ')');
      }
    } catch (e) {
      if (closed) break;
      await wv.evaluateJavaScript('done(' + JSON.stringify(msg.id || '') + ',false,' + JSON.stringify('Failed: ' + (e.message || e)) + ',null)');
    }
  }
}

// ── Entry ────────────────────────────────────────────────────────────────────

async function main() {
  const family = config.widgetFamily || 'medium';
  let token = Keychain.contains(TOKEN_KEY) ? Keychain.get(TOKEN_KEY) : null;
  let doc = null;
  let problem = null;
  if (!config.runsInWidget) {
    await selfUpdate();
    if (!token) token = await login();
  }
  try {
    if (!token) throw Object.assign(new Error('Not logged in'), { login: true });
    doc = await fetchGrid(token);
    if (!doc || !doc.generatedAt) problem = (doc && doc.note) || 'No data yet. Try again later.';
  } catch (e) {
    if (e.login) {
      if (Keychain.contains(TOKEN_KEY)) Keychain.remove(TOKEN_KEY);
      problem = 'Not logged in. Open Scriptable and run Campaigns.';
      if (!config.runsInWidget) {
        token = await login();
        if (token) { doc = await fetchGrid(token); problem = doc && doc.generatedAt ? null : (doc && doc.note) || 'No data yet.'; }
      }
    } else {
      problem = 'Could not reach the server: ' + (e.message || e);
    }
  }
  if (config.runsInWidget) {
    Script.setWidget(build(doc, family, problem));
  } else if (token && doc) {
    await fullView(token, doc);
  } else {
    const a = new Alert();
    a.title = 'Campaigns';
    a.message = problem || 'Nothing to show.';
    a.addAction('OK');
    await a.present();
  }
  Script.complete();
}

await main();
