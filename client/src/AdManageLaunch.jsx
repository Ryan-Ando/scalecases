import { remainingSets } from './campaignCapacity.js';
import { rejectionIndex } from './rejectionHistory.js';
import { selectCopy } from './adCopy.js';
import { useState, useEffect, useMemo, useCallback } from 'react';
import { LOCAL_LIBRARY_URL, refreshLibrary } from './useCreativeLibrary.js';
import { creativeKey } from './creativeMatching.js';
import { ItemCard } from './Disclaimers.jsx';
import { w, WORKER_URL, siteLogin } from './disclaimerWorker.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const CAMPAIGN_KEY = 'admanageCampaigns';
const DRAFTS_KEY = 'admanageDrafts';   // group → recent drafts saved from this browser

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}/api/admanage${path}`, opts);
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) { const e = new Error(data.error || res.statusText); e.data = data; throw e; }
  return data;
}
function savedCampaigns() {
  try { return JSON.parse(localStorage.getItem(CAMPAIGN_KEY) || '{}'); } catch { return {}; }
}
function savedDrafts() {
  try { return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}'); } catch { return {}; }
}

const STATES = new Set('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' '));
// The state a file was made for: its state folder, or a "LSS CO" / "CA LSS" tag in the name.
// null = the default version, which carries the default disclaimer.
function fileState(f) {
  if (f.state) return f.state;
  const m = f.name.match(/\bLSS[ _-]*([A-Za-z]{2})\b/i) || f.name.match(/\b([A-Za-z]{2})[ _-]+LSS\b/i);
  const st = m?.[1].toUpperCase();
  return STATES.has(st) ? st : null;
}

// Only this state's own versions (the disclaimer tool's "new disclaimer" output first), then the
// default versions. Another state's version is never offered: it carries that state's disclaimer.
function rankFiles(files, state) {
  return files.filter(f => [state, null].includes(fileState(f))).sort((a, b) =>
    Number(fileState(b) === state) - Number(fileState(a) === state) ||
    Number(/\/new disclaimer\//i.test(b.relativePath)) - Number(/\/new disclaimer\//i.test(a.relativePath)) ||
    b.relativePath.localeCompare(a.relativePath));
}
const fileName = f => f.relativePath.split('/').pop();

// One new ad set per checked ad, in the checked campaign, using the state's AdManage copy template.
export default function AdManageLaunch({ brand, state, picked, onUnpick, onPick, groups, library }) {
  const group = `${brand} ${state}`;
  const [refreshCount, setRefreshCount] = useState(0);
  const [counting, setCounting] = useState('');
  const [countNote, setCountNote] = useState(null);
  async function refreshSets(c) {
    setCounting(c.campaignId);
    setCountNote(null);
    try {
      const query = new URLSearchParams({campaignId:c.campaignId, accountId:c.accountId});
      const data = await api('/campaign-count?' + query, {cache:'no-store'});
      if (!Number.isInteger(data.adSetCount) || data.campaignId !== c.campaignId) throw Error('Count unavailable');
      setSetup(prev => prev && ({...prev, campaigns:prev.campaigns.map(row =>
        row.campaignId === c.campaignId ? {...row, adSetCount:data.adSetCount} : row)}));
      setCountNote({id:c.campaignId, text:'Checked ' + new Date().toLocaleTimeString()});
    } catch (e) {
      setCountNote({id:c.campaignId, error:true, text:e.message});
    } finally { setCounting(''); }
  }
  const [setup, setSetup] = useState(null);
  const [error, setError] = useState('');
  const [campaignId, setCampaignId] = useState(() => savedCampaigns()[group] || '');
  const [chosenId, setTemplateId] = useState('');
  const [fileChoice, setFileChoice] = useState({});   // ad name → library file id
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState([]);
  const [drafts, setDrafts] = useState(() => savedDrafts()[group] || []);

  useEffect(() => {
    let live = true;
    api(`/setup?brand=${encodeURIComponent(brand)}&state=${encodeURIComponent(state)}${refreshCount ? "&refresh=1" : ""}`)
      .then(d => { if (!live) return; setSetup(d); setTemplateId(''); })
      .catch(e => live && setError(e.message));
    return () => { live = false; };
  }, [brand, state, refreshCount]);

  const byKey = useMemo(() => new Map(groups.map(g => [g.key, g])), [groups]);
  // States with their own disclaimer have state versions in the library; the rest use the default
  const ownDisclaimer = useMemo(() => groups.some(g => g.files.some(f => fileState(f) === state)), [groups, state]);
  const rows = useMemo(() => [...picked].map(name => {
    const g = byKey.get(creativeKey(name));
    const files = g ? rankFiles(g.files, state) : [];
    const file = files.find(f => f.id === fileChoice[name]) || files[0] || null;
    const stateVersion = !!file && fileState(file) === state;
    // A state with its own disclaimer can't run the default version; the default is what gets converted
    const needsVersion = !!file && ownDisclaimer && !stateVersion;
    // Only other states' versions: any of them can be turned into the default version (the worker
    // replaces the burned-in disclaimer), the newest disclaimer-tool output first
    const others = g && !file ? [...g.files].sort((a, b) =>
      Number(/\/new disclaimer\//i.test(b.relativePath)) - Number(/\/new disclaimer\//i.test(a.relativePath)) ||
      b.relativePath.localeCompare(a.relativePath)) : [];
    const problem = !g ? 'no local file found' : !file ? `only other states' versions exist — no default or ${state} version`
      : needsVersion ? `no ${state} version yet` : '';
    return { name, files, file, stateVersion, needsVersion, needsDefault: others.length > 0, source: file || others[0] || null, problem };
  }), [picked, byKey, state, fileChoice, ownDisclaimer]);

  // ── State versions through the local disclaimer worker (same render → review → approve flow
  // as the Disclaimers tab; nothing is written to the library until approved) ──
  const [made, setMade] = useState({});        // ad name → { jobId, idx, kind }  (kind 'prep' = text swaps only, for upload)
  const [workerJobs, setWorkerJobs] = useState({}); // jobId → job
  const [makeErr, setMakeErr] = useState('');
  const [making, setMaking] = useState(false);
  const [swapsOn, setSwapsOn] = useState(() => localStorage.getItem('launchSwapsOn') !== '0');
  // Fresh metadata: the server rewrites each file's container tags (new id, date, software) before
  // AdManage stores it, so Meta sees a new file. Pixels and video streams are unchanged.
  const [freshOn, setFreshOn] = useState(() => localStorage.getItem('launchFreshMeta') === '1');
  const [freshCheck, setFreshCheck] = useState(null);   // { images, video, ffmpeg, error } from the server
  useEffect(() => { if (freshOn && !freshCheck) api('/fresh-check').then(setFreshCheck).catch(e => setFreshCheck({ images: true, video: false, error: e.message })); }, [freshOn, freshCheck]);
  const [swapList, setSwapList] = useState(null);   // the worker's saved phrase list, e.g. Crash Payout Service → Crash Aid Service
  useEffect(() => { w('/state').then(s => setSwapList(s.settings?.swaps || [])).catch(() => setSwapList([])); }, []);
  const missing = rows.filter(r => r.needsVersion && !made[r.name]);
  const missingDefault = rows.filter(r => r.needsDefault && !made[r.name]);
  const isImage = f => /\.(png|jpe?g|webp)$/i.test(f.relativePath);
  // rows whose file is already the right disclaimer version still need the text swaps applied for upload
  const needsPrep = rows.filter(r => swapsOn && (swapList?.length ?? 0) > 0 && r.file && !r.problem && isImage(r.file) && !made[r.name]);

  // kind 'state': this state's version from the default one; kind 'default': the default version
  // (no state tag in its name) from another state's version
  async function makeVersions(list, kind = 'state') {
    setMaking(true); setMakeErr('');
    try {
      const { disclaimers, settings } = await w('/state');
      const swaps = swapsOn ? (settings?.swaps || []) : [];
      const lastFolder = d => (d.parent || '').split(/[\\/]/).filter(Boolean).pop() || '';
      const disc = kind === 'default' ? disclaimers.filter(d => d.default)
        : disclaimers.filter(d => !d.default && lastFolder(d).toUpperCase() === state);
      const label = kind === 'default' ? 'default' : state;
      if (!disc.length) throw new Error(kind === 'default'
        ? 'No default disclaimer saved in the Disclaimers tab library'
        : `No ${state} disclaimer saved in the Disclaimers tab library (its destination folder must end in /${state})`);
      if (disc.length > 1) throw new Error(`More than one ${label} disclaimer in the library (${disc.map(d => d.name).join(', ')}) — use the Disclaimers tab to pick one`);
      // The library folder, e.g. {root}/2026 B2C: a state disclaimer's destination is a state folder
      // inside it; the default disclaimer's destination is the library folder itself
      const base = kind === 'default' ? disc[0].parent.replace(/[\\/]+$/, '') : disc[0].parent.replace(/[\\/]+[^\\/]+[\\/]*$/, '');
      const job = await w('/jobs', { method: 'POST', timeout: 60000,
        body: { files: list.map(r => `${base}/${r.source.relativePath}`), targets: [{ parent: disc[0].parent, disclaimer_id: disc[0].id }], swaps, site: siteLogin() } });
      setWorkerJobs(j => ({ ...j, [job.id]: job }));
      setMade(m => ({ ...m, ...Object.fromEntries(list.map((r, idx) => [r.name, { jobId: job.id, idx, kind }])) }));
    } catch (e) {
      setMakeErr(/fetch|network|load failed/i.test(e.message) ? 'The disclaimer worker is not running on this computer' : e.message);
    } finally { setMaking(false); }
  }

  // Text swaps only (AI edit through the site's Gemini route), on files that already carry the
  // right disclaimer. The result stays in the worker's staging and is uploaded from there after
  // review; the library is not touched.
  async function prepareAds(list) {
    setMaking(true); setMakeErr('');
    try {
      const { disclaimers, settings } = await w('/state');
      const disc = disclaimers[0];
      if (!disc) throw new Error('No disclaimer saved in the Disclaimers tab library');
      const job = await w('/jobs', { method: 'POST', timeout: 60000,
        body: { files: list.map(r => `{creative}/${r.file.relativePath}`), targets: [{ parent: disc.parent, disclaimer_id: disc.id }],
                swaps: settings?.swaps || [], disclaimer: false, launch_only: true, site: siteLogin() } });
      setWorkerJobs(j => ({ ...j, [job.id]: job }));
      setMade(m => ({ ...m, ...Object.fromEntries(list.map((r, idx) => [r.name, { jobId: job.id, idx, kind: 'prep' }])) }));
    } catch (e) {
      setMakeErr(/fetch|network|load failed/i.test(e.message) ? 'The disclaimer worker is not running on this computer' : e.message);
    } finally { setMaking(false); }
  }

  const trackedJobs = [...new Set(Object.values(made).map(m => m.jobId))];
  const refreshJobs = useCallback(async () => {
    const fresh = await Promise.all(trackedJobs.map(id => w(`/jobs/${id}`).catch(() => null)));
    setWorkerJobs(j => ({ ...j, ...Object.fromEntries(fresh.filter(Boolean).map(x => [x.id, x])) }));
  }, [trackedJobs.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const itemFor = name => { const m = made[name]; return m && workerJobs[m.jobId]?.items[m.idx]; };
  const rendering = Object.keys(made).some(n => ['queued', 'running'].includes(itemFor(n)?.status));
  const approved = Object.keys(made).filter(n => itemFor(n)?.status === 'approved');
  useEffect(() => {   // follow renders until they reach review
    if (!rendering) return;
    const t = setInterval(() => void refreshJobs(), 3000);
    return () => clearInterval(t);
  }, [rendering, refreshJobs]);
  useEffect(() => {   // approved files reach the creative helper on its next scan (once a minute)
    if (!approved.length) return;
    const t = setInterval(() => void refreshLibrary(), 20000);
    return () => clearInterval(t);
  }, [approved.length]);
  useEffect(() => {   // once the library has the state version, the row is fixed: stop tracking it
    const done = Object.keys(made).filter(n => {
      const r = rows.find(x => x.name === n);
      if (made[n].kind === 'prep') return false;
      return made[n].kind === 'default' ? !!r?.file : r?.stateVersion;
    });
    if (done.length) setMade(m => Object.fromEntries(Object.entries(m).filter(([n]) => !done.includes(n))));
  }, [rows]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {   // a prep render that found nothing to change needs no review: approve it so the original uploads
    for (const n of Object.keys(made)) {
      const it = itemFor(n);
      if (made[n].kind === 'prep' && it?.status === 'review' && it.result && !it.result.changed) {
        w(`/jobs/${made[n].jobId}/items/${made[n].idx}/approve`, { method: 'POST', body: {} }).then(() => refreshJobs()).catch(() => {});
      }
    }
  }, [workerJobs]); // eslint-disable-line react-hooks/exhaustive-deps
  const prepState = name => {   // 'ready' | 'pending' | null (no prep needed / not started)
    const m = made[name]; if (!m || m.kind !== 'prep') return null;
    const it = itemFor(name);
    if (!it) return 'pending';
    if (it.status === 'approved') return 'ready';
    if (it.status === 'rejected' || it.status === 'error') return 'failed';
    return 'pending';
  };

  // Campaigns that are off aren't offered
  const liveCampaigns = (setup?.campaigns || []).filter(c => c.status === 'ACTIVE');
  const campaign = liveCampaigns.find(c => c.campaignId === campaignId);
  const template = selectCopy(setup?.templates || [], campaign, chosenId);
  const templateId = template?.id || '';
  const prepPending = rows.some(r => prepState(r.name) === 'pending');
  const slots = remainingSets(campaign);
  const ready = rows.length <= slots && campaign && template && rows.length && rows.every(r => !r.problem) && library.connected && !busy && needsPrep.length === 0 && !prepPending;
  const matches = query.trim().length < 2 ? [] : groups
    .filter(g => g.name.toLowerCase().includes(query.trim().toLowerCase()) && !picked.has(g.name)).slice(0, 8);

  function chooseCampaign(id) {
    const next = id === campaignId ? '' : id;
    setCampaignId(next);
    setTemplateId('');
    try { localStorage.setItem(CAMPAIGN_KEY, JSON.stringify({ ...savedCampaigns(), [group]: next })); } catch { /* storage blocked */ }
  }
  const [review, setReview] = useState(null);
  const [revision, setRevision] = useState({});
  const checking = rows.length > 0;
  useEffect(() => {
    if (!checking) return;
    let live = true;
    async function check() {
      try {
        const res = await fetch(BASE + '/api/facebook/rejections');
        if (!res.ok) throw Error();
        const data = await res.json();
        if (live) setReview(data);
      } catch { if (live) setReview({ unavailable:true }); }
    }
    check();
    const timer = setInterval(check, 15*60000);
    return () => { live = false; clearInterval(timer); };
  }, [checking, refreshCount]);
  const rejected = useMemo(() => rejectionIndex(review?.ads || []), [review]);
  const flagged = rows.filter(r => rejected(r.name, r.file?.name).length);
  const tagged = flagged.filter(r => revision[r.name]);
  const note = line => setLog(l => [...l, line]);

  async function saveDraft() {
    if (rows.length > slots) return;
    // prepared (text-swapped) files come from the worker's staging; the rest from the library
    const swapped = r => { const m = made[r.name]; const it = itemFor(r.name); return m?.kind === 'prep' && it?.status === 'approved' && it.result?.changed ? m : null; };
    const ads = rows.map(r => ({ pick: r.name, adName: r.file.name, file: r.file, prep: swapped(r) }));
    const warning = !review || review.unavailable || review.failed?.length ? 'Meta rejection check incomplete.\n' : '';
    const ok = window.confirm(
      warning + (flagged.length ? 'Previous rejection name matches: ' + flagged.map(r => r.name).join(', ') + '\n' : '') +
      (tagged.length ? 'Draft label: Copy revision (' + tagged.length + ')\n' : '') +
      `Save ${ads.length} ad${ads.length > 1 ? 's' : ''} as an AdManage draft for "${campaign.name}" (${campaign.accountName})?\n\n` +
      `Each gets its own new empty ad set (copied from the campaign's newest active ad set) right away, with the "${template.name}" copy from ${template.businessId}. ` +
      `The ads only go to Facebook when you launch the draft in AdManage.\n\n` +
      (freshOn ? 'Fresh metadata: each file gets new container metadata (unique id, creation time, software tag) before upload.\n' : '') +
      ads.map(a => { const r = rows.find(x => x.name === a.pick); return `• ${a.file.name} (${r.stateVersion ? `${state} disclaimer` : 'default disclaimer'}${a.prep ? ', text swapped' : ''}${freshOn ? ', fresh metadata' : ''})`; }).join('\n'));
    if (!ok) return;
    setBusy(true); setLog([]);
    try {
      for (const a of ads) {
        note(`Uploading ${fileName(a.file)}${a.prep ? ' (text-swapped version)' : ''}${freshOn ? ' with fresh metadata' : ''}…`);
        const freshQ = freshOn ? '&fresh=1' : '';
        // Swapped: the worker's rendered copy. Otherwise from this computer's helper through the
        // browser, or server to server from Google Drive
        const up = a.prep
          ? await (async () => {
            const blob = await (await fetch(`${WORKER_URL}/jobs/${a.prep.jobId}/items/${a.prep.idx}/file`, { targetAddressSpace: 'loopback' })).blob();
            return api(`/upload?fileName=${encodeURIComponent(fileName(a.file))}${freshQ}`, {
              method: 'POST', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' },
            });
          })()
          : library.source === 'local'
          ? await (async () => {
            const blob = await (await fetch(`${LOCAL_LIBRARY_URL}/preview/${a.file.id}`, { targetAddressSpace: 'loopback' })).blob();
            return api(`/upload?fileName=${encodeURIComponent(fileName(a.file))}${freshQ}`, {
              method: 'POST', body: blob, headers: { 'Content-Type': blob.type || 'application/octet-stream' },
            });
          })()
          : await api(`/upload-drive?id=${encodeURIComponent(a.file.id)}${freshQ}`, { method: 'POST' });
        a.mediaUrl = up.url;
        if (freshOn) note(up.fresh?.skipped ? `  metadata not changed: ${up.fresh.skipped}` : up.fresh ? `  metadata rewritten (${up.fresh.kind}: dropped ${up.fresh.dropped.length ? up.fresh.dropped.join(', ') : 'nothing'}; new id ${up.fresh.id.slice(0, 8)}…)` : '  metadata: no report from the server');
      }
      note('Creating ad sets and the draft…');
      const title = (tagged.length ? "[Copy revision (" + tagged.length + ")] " : "") + `${group} — ${ads.length} ad${ads.length > 1 ? 's' : ''} — ${new Date().toLocaleDateString()}`;
      const r = await api('/draft', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: campaign.accountId, campaignId, templateId, title, ads: ads.map(a => ({ adName: a.adName, mediaUrl: a.mediaUrl })) }),
      });
      note(`✓ Copied ad set "${r.source.name}" ${r.adSets.length}× and saved draft ${r.draftId}. Review and launch it in AdManage (link below).`);
      setSetup(prev => ({...prev, campaigns:prev.campaigns.map(c => c.campaignId === campaignId && Number.isFinite(slots)
        ? {...c,adSetCount:Number(c.adSetCount)+r.adSets.length} : c)}));
      const next = [{ revisions: tagged.map(row => ({name:row.name, priorIds:rejected(row.name,row.file?.name).map(a=>a.id),templateId})), id: r.draftId, url: r.draftUrl, title, campaign: campaign.name, ads: ads.map(a => a.adName), at: Date.now() }, ...drafts].slice(0, 5);
      setDrafts(next);
      try { localStorage.setItem(DRAFTS_KEY, JSON.stringify({ ...savedDrafts(), [group]: next })); } catch { /* storage blocked */ }
      ads.forEach(a => onUnpick(a.pick));
    } catch (e) {
      note(`✗ ${e.message}`);
      if (e.data?.adSets?.length) note(`Confirmed copies: ${e.data.adSets.map(s => s.adName + ' (' + s.adSetId + ')').join(', ')}. Check these before retrying.`);
    } finally { setBusy(false); }
  }

  const box = { fontSize: 12, padding: '10px 14px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8, marginBottom: 10 };
  const refreshButton = <button className="btn btn--sm" disabled={busy || !!counting} onClick={() => {
    setCountNote(null);
    setError('');
    setSetup(null);
    setRefreshCount(n => n + 1);
  }}>Refresh campaigns</button>;
  if (error) return <div style={{ ...box, color: '#fb9292' }}>AdManage: {error} {refreshButton}</div>;
  if (!setup) return <div style={{ ...box, color: 'var(--text-muted)' }}>Loading AdManage campaigns for {group}…</div>;

  return (
    <div style={box}>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>AdManage draft — 1 ad per new ad set {refreshButton}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', marginBottom: 8 }}>
        {liveCampaigns.length === 0 && <span style={{ color: 'var(--text-muted)' }}>No active {group} campaigns in AdManage.</span>}
        {liveCampaigns.map(c => (
          <div key={c.campaignId} style={{display:'flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
            <input type="checkbox" checked={c.campaignId === campaignId} onChange={() => chooseCampaign(c.campaignId)} />
            <span style={{ fontWeight: c.campaignId === campaignId ? 700 : 400 }}>{c.name}</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{c.accountName}{Number.isFinite(remainingSets(c)) && (' / ' + c.adSetCount + '/200 ad sets (' + remainingSets(c) + ' free)')}</span>
          </label>
          <button type="button" className="btn btn--sm" disabled={busy || !!counting}
            aria-label={'Refresh ad set count for ' + c.name + ' in ' + c.accountName}
            onClick={() => refreshSets(c)}>{counting === c.campaignId ? 'Checking…' : '↻ Refresh count'}</button>
          {countNote?.id === c.campaignId && <small role="status" style={{color:countNote.error?'#fb9292':'var(--text-muted)'}}>{countNote.text}</small>}
          </div>
        ))}
      </div>
      <div style={{ marginBottom: 8 }}>
        {rows.length > slots && <div role="alert" style={{color:'#fb9292',marginBottom:8}}>
          {campaign.name} has room for {slots} more ad sets. This draft needs {rows.length}. After deleting ad sets, click Refresh count.
        </div>}
        Copy template:{' '}
        {setup.templates.length === 0 ? <span style={{ color: '#fb9292' }}>no "{group}" template in AdManage</span>
          : setup.templates.length === 1 && template ? <strong>{setup.templates[0].name}</strong>
          : <select disabled={!campaign || busy} value={templateId} onChange={e => setTemplateId(e.target.value)}>
              <option disabled value="">{campaign ? 'Choose a template' : 'Select a campaign first'}</option>
              {setup.templates.map(t => <option key={t.id} value={t.id}>{t.name} ({t.businessId})</option>)}
            </select>}
        {campaign && template && template.businessId !== campaign.accountId &&
          <span style={{ color: 'var(--text-muted)' }}> · using copy and destination link from another account</span>}
      </div>

      {rows.length === 0 && <div style={{ color: 'var(--text-muted)', marginBottom: 6 }}>Check ads in the table below, or add any creative:</div>}
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }} title="Before upload the server strips every tag from the file (EXIF, XMP, comments, container tags) and writes a new unique id, creation time and software tag. Pixels and video streams are untouched, so the ad looks identical but is a different file to Meta.">
        <input type="checkbox" checked={freshOn} onChange={e => { setFreshOn(e.target.checked); localStorage.setItem('launchFreshMeta', e.target.checked ? '1' : '0'); }} />
        Fresh metadata before launch <span style={{ color: 'var(--text-muted)' }}>(new file id, date and software tag on every ad in this draft)</span>
        {freshOn && freshCheck && !freshCheck.video && <span style={{ color: '#fb9292' }}>video rewrite unavailable on the server{freshCheck.error ? `: ${freshCheck.error}` : ''}; images only</span>}
      </label>
      <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }} title="Applied by the AI image edit through the site; review each change before it uploads">
        <input type="checkbox" checked={swapsOn} onChange={e => { setSwapsOn(e.target.checked); localStorage.setItem('launchSwapsOn', e.target.checked ? '1' : '0'); }} />
        Text swaps before launch{swapList?.length ? `: ${swapList.map(s => `"${s.find}" → "${s.replace}"`).join(', ')}` : swapList ? ' (none saved in the Disclaimers tab)' : ''}
      </label>
      {needsPrep.length > 0 && (
        <button className="btn btn--sm btn--primary" style={{ marginBottom: 6 }} disabled={making || busy} onClick={() => void prepareAds(needsPrep)}>
          {making ? 'Starting…' : `Prepare ${needsPrep.length} ad${needsPrep.length > 1 ? 's' : ''} (apply text swaps)`}
        </button>
      )}
      {missing.length > 1 && (
        <button className="btn btn--sm" style={{ marginBottom: 6 }} disabled={making || busy} onClick={() => void makeVersions(missing)}>
          {making ? 'Starting…' : `Make all ${missing.length} missing ${state} versions`}
        </button>
      )}
      {missingDefault.length > 1 && (
        <button className="btn btn--sm" style={{ marginBottom: 6, marginLeft: 6 }} disabled={making || busy} onClick={() => void makeVersions(missingDefault, 'default')}>
          {making ? 'Starting…' : `Make all ${missingDefault.length} missing default versions`}
        </button>
      )}
      {makeErr && <div style={{ color: '#fb9292', marginBottom: 6 }}>{makeErr}</div>}
      {checking && <div style={{marginBottom:8,color:'var(--text-muted)'}}>
        {!review ? 'Checking Meta rejections...' : review.unavailable ? 'Rejection check unavailable' :
          (review.failed.length ? 'Partial check (' + review.failed.length + ' accounts unavailable)' : 'Checked ' + new Date(review.checked).toLocaleTimeString()) +
          ' - ' + flagged.length + ' possible matches by name. Only observed rejections are included.'}
      </div>}
      {rows.map(r => {
        const hits = rejected(r.name,r.file?.name);
        const item = itemFor(r.name);
        return (
          <div key={r.name} style={{ marginBottom: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn--sm" onClick={() => onUnpick(r.name)} disabled={busy} title="Remove">✕</button>
              <span style={{ fontWeight: 600 }}>{r.name}</span>
              {hits.length > 0 && <details style={{color:'#db9629'}}>
                <summary style={{cursor:'pointer'}}>Rejection history ({hits.length} name matches)</summary>
                {hits.map(a => <div key={a.id}>{a.name} / {a.campaign} / ad {a.id} / seen {new Date(a.seen).toLocaleDateString()}</div>)}
                <label><input type="checkbox" disabled={busy} checked={!!revision[r.name]}
                  onChange={e=>setRevision({...revision,[r.name]:e.target.checked})}/> Label draft as a copy revision</label>
              </details>}
              {r.file && <select value={r.file.id} onChange={e => setFileChoice(m => ({ ...m, [r.name]: e.target.value }))} disabled={busy}>
                {r.files.map(f => <option key={f.id} value={f.id}>{f.relativePath}{fileState(f) ? '' : ' (default)'}</option>)}
              </select>}
              {r.problem
                ? <span style={{ color: '#fb9292' }}>{r.problem}{r.problem === 'no local file found' && !library.connected ? ' (creative library not connected)' : ''}</span>
                : <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{r.stateVersion ? `${state} disclaimer` : 'default disclaimer'}</span>}
              {r.needsVersion && !made[r.name] && (
                <button className="btn btn--sm" disabled={making || busy} onClick={() => void makeVersions([r])}>Make {state} version</button>
              )}
              {r.needsDefault && !made[r.name] && (
                <button className="btn btn--sm" disabled={making || busy} onClick={() => void makeVersions([r], 'default')}
                  title={`From ${r.source.relativePath}: replaces its disclaimer with the default one, saved without a state tag in the name`}>Make default version</button>
              )}
              {item?.status === 'approved' && made[r.name]?.kind !== 'prep' && <span style={{ color: '#15803d', fontSize: 11 }}>approved — appears here within ~2 minutes</span>}
              {prepState(r.name) === 'ready' && <span style={{ color: '#15803d', fontSize: 11 }}>{item.result?.changed ? 'text swapped — ready to upload' : 'phrase not in this ad — original will upload'}</span>}
              {prepState(r.name) === 'failed' && <button className="btn btn--sm" disabled={making || busy} onClick={() => { setMade(m => { const n = { ...m }; delete n[r.name]; return n; }); }}>Prep failed — retry</button>}
            </div>
            {item && item.status !== 'approved' && (
              <div style={{ marginTop: 6 }}><ItemCard job={workerJobs[made[r.name].jobId]} item={item} onChanged={() => void refreshJobs()} /></div>
            )}
          </div>
        );
      })}
      <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Add another creative by name…" disabled={busy}
        style={{ fontSize: 12, padding: '3px 6px', width: 260, marginTop: 4, border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg)', color: 'var(--text)' }} />
      {matches.map(g => (
        <div key={g.key}><button className="btn btn--sm" style={{ marginTop: 2 }} onClick={() => { onPick(g.name); setQuery(''); }}>+ {g.name}</button></div>
      ))}

      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 }}>
        <button className="btn btn--sm" onClick={saveDraft} disabled={!ready || !!counting}>
          {busy ? 'Saving…' : `Save ${rows.length || ''} as AdManage draft`}
        </button>
        <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>
          {!campaign ? 'Check a campaign. ' : ''}{!template ? 'No copy template. ' : ''}{!library.connected ? 'Creative library not connected. ' : ''}{rows.some(r => r.problem) ? 'Fix or remove the ads marked in red. ' : ''}{needsPrep.length ? 'Prepare the ads (text swaps) first. ' : prepPending ? 'Review the text swaps above. ' : ''}
        </span>
      </div>
      {log.length > 0 && <div style={{ marginTop: 8, lineHeight: 1.5 }}>{log.map((l, i) => <div key={i}>{l}</div>)}</div>}
      {drafts.length > 0 && (
        <div style={{ marginTop: 8, lineHeight: 1.6 }}>
          <div style={{ color: 'var(--text-muted)', fontSize: 11 }}>Drafts saved from here (launch them in AdManage):</div>
          {drafts.map(d => (
            <div key={d.id}>
              <a href={d.url} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>Open draft {d.id} in AdManage ↗</a>
              <span style={{ color: 'var(--text-muted)', fontSize: 11 }}> {d.revisions?.length ? '[Copy revision] ' : ''}{d.campaign} · {d.ads.join(', ')} · {new Date(d.at).toLocaleString()}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
