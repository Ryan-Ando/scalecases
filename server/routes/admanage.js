import { inScope } from '../campaignScope.js';
// AdManage launcher for the Relaunch tab: one new ad set per ad, copied from the newest
// active ad set of the chosen campaign, with that state's AdManage ad copy template. The ads are
// saved as an AdManage draft; nothing reaches Facebook until the draft is launched in AdManage.
// Writes go through AdManage's own key (ADMANAGE_API_KEY), not the read-only FB token. The site
// login (requireLogin in auth.js) guards these routes; because they create live Meta objects they
// stay off until APP_PASSWORD is set, instead of being open like the rest of an unprotected site.

import { metaAccounts } from '../admanageAccounts.js';
import { checkAdManage } from '../admanageResponse.js';
import { liveCampaignCount } from './facebook.js';
import { freshenFile, ffmpegPath } from '../freshMetadata.js';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Router } from 'express';
import fetch from 'node-fetch';
import crypto from 'crypto';
import { extractState, extractBrand } from './sheets.js';
import { libraryFile } from './drive.js';

const router = Router();
const API = 'https://api.admanage.ai';

router.use((req, res, next) => {
  if (!process.env.ADMANAGE_API_KEY) return res.status(503).json({ error: 'ADMANAGE_API_KEY is not set on the server' });
  if (!process.env.APP_PASSWORD) return res.status(503).json({ error: 'Set APP_PASSWORD (the site password) on the server to launch through AdManage' });
  next();
});

async function am(path, { method = 'GET', body } = {}) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${process.env.ADMANAGE_API_KEY}`,
        'User-Agent': 'scalecases/1.0',   // Cloudflare in front of AdManage rejects library default agents
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 && attempt < 2) {
      await new Promise(ok => setTimeout(ok, (parseInt(r.headers.get('retry-after'), 10) || 5) * 1000));
      continue;
    }
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { error: text.slice(0, 300) }; }
    return checkAdManage(path, method, r, json);
  }
}

let cache = { at: 0, accounts: null, campaigns: null, templates: null };
const liveCounts = new Map();
function countFor(c) {
  const live = liveCounts.get(c.campaignId);
  if (live && Date.now() - live.at < 15 * 60000) return live.count;
  liveCounts.delete(c.campaignId);
  return c.adSetCount;
}

router.get('/campaign-count', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { campaignId, accountId } = req.query;
    const d = cache.campaigns ? cache : await directory();
    const c = d.campaigns.find(row => row.campaignId === campaignId && row.accountId === accountId);
    if (!c) return res.status(404).json({error:'Campaign unavailable. Refresh campaigns.'});
    const count = await liveCampaignCount(accountId, campaignId);
    liveCounts.set(campaignId, {count, at:Date.now()});
    c.adSetCount = count;
    res.json({campaignId, adSetCount:count});
  } catch {
    res.status(502).json({error:'Meta count unavailable. Previous count kept. Try again.'});
  }
});
let loading = null;   // the Relaunch tab asks for every state at once; share one load
let forcedLoad = null;
function directory(force) {
  if (forcedLoad) return forcedLoad;
  if (force) {
    // Finish an older cached read first so it cannot overwrite the refreshed list.
    forcedLoad = Promise.resolve(loading).catch(() => {}).then(() => loadDirectory(true))
      .finally(() => { forcedLoad = null; });
    return forcedLoad;
  }
  if (cache.accounts && Date.now() - cache.at < 5 * 60_000) return Promise.resolve(cache);
  if (!loading) loading = loadDirectory().finally(() => { loading = null; });
  return loading;
}
async function loadDirectory(refresh = false) {
  const accounts = await metaAccounts(am);
  const campaigns = [];
  for (const a of accounts) {
    for (let page = 1; page < 20; page++) {
      const r = await am(`/v1/campaigns?accountId=${a.accountId}&platform=facebook&limit=100&page=${page}${refresh && page === 1 ? "&refresh=true" : ""}`);
      const rows = r.data || [];
      campaigns.push(...rows.filter(c => inScope(a.accountId, c.campaignName)).map(c => ({ ...c, accountName: a.accountName, workspaceId: a.workspaceId })));
      if (rows.length < 100) break;
    }
  }
  const templates = [];
  for (let page = 1; page < 20; page++) {
    const rows = (await am(`/v1/templates/ad-copy?pageSize=100&page=${page}`)).data || [];
    templates.push(...rows.map(t => ({ id: t.id, name: t.name, businessId: t.businessId })));
    if (rows.length < 100) break;
  }
  cache = { at: Date.now(), accounts, campaigns, templates };
  return cache;
}

// "LSS CO" / "Bulktide CO" — the same brand + state reading the campaign names use
function templateKey(name) {
  const st = extractState(name);
  return st ? `${extractBrand(name)} ${st}` : null;
}

// GET /api/admanage/groups — every brand + state AdManage can launch into: those with a copy
// template, with how many of their campaigns are live (the "Launch any ad" panel's choices)
router.get('/groups', async (req, res) => {
  try {
    const d = await directory(req.query.refresh === '1');
    const groups = new Map();
    const at = key => groups.get(key) || groups.set(key, { brand: key.split(' ')[0], state: key.split(' ').slice(-1)[0], templates: 0, liveCampaigns: 0 }).get(key);
    for (const t of d.templates) { const k = templateKey(t.name); if (k) at(k).templates++; }
    for (const c of d.campaigns) {
      const k = templateKey(c.campaignName);
      if (k && groups.has(k) && c.status === 'ACTIVE') at(k).liveCampaigns++;
    }
    res.json([...groups.values()].sort((a, b) => a.brand.localeCompare(b.brand) || a.state.localeCompare(b.state)));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// GET /api/admanage/setup?brand=LSS&state=CO — campaigns and copy templates for one group
router.get('/setup', async (req, res) => {
  try {
    const { brand, state } = req.query;
    const d = await directory(req.query.refresh === '1');
    const campaigns = d.campaigns
      .filter(c => extractState(c.campaignName) === state && extractBrand(c.campaignName) === brand)
      .sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || (b.totalSpend || 0) - (a.totalSpend || 0))
      .map(c => ({ campaignId: c.campaignId, name: c.campaignName, status: c.status, accountId: c.accountId, accountName: c.accountName, adSetCount: countFor(c) }));
    const templates = d.templates.filter(t => templateKey(t.name) === `${brand} ${state}`);
    res.json({ campaigns, templates });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// POST /api/admanage/upload?fileName=x.mp4 — raw file body, relayed to AdManage's media
// storage (the browser can't: the storage refuses cross-origin uploads and the proxy needs the key)
async function storeMedia(name, body, size, contentType) {
  const dot = name.lastIndexOf('.');
  // AdManage stores by file name; a suffix keeps a re-upload from replacing a live ad's media
  const stored = `${dot > 0 ? name.slice(0, dot) : name}_${crypto.randomBytes(4).toString('hex')}${dot > 0 ? name.slice(dot) : ''}`;
  const slot = await am('/v1/media/get-upload-url', { method: 'POST', body: { fileName: stored } });
  const put = await fetch(slot.url, {
    method: 'PUT', body,
    headers: { 'Content-Type': contentType || 'application/octet-stream', 'Content-Length': String(size) },
  });
  if (!put.ok) throw new Error(`storage upload failed (${put.status})`);
  await am('/v1/media/confirm-upload', { method: 'POST', body: { url: slot.publicUrl, fileName: stored } });
  if (/\.(mp4|mov|m4v|webm)$/i.test(stored)) {
    am('/v1/media/generate-thumbnail', { method: 'POST', body: { url: slot.publicUrl } }).catch(() => {});
  }
  return slot.publicUrl;
}

// ?fresh=1 (the launcher's "Fresh metadata" checkbox): the body is spooled to a temp file, its
// container metadata is rewritten (freshMetadata.js) and the rewritten file is what AdManage gets.
// The response carries { fresh: { kind, dropped, added } } or { fresh: { skipped } }.
async function withFresh(name, stream, size, contentType, fresh) {
  if (!fresh) return { url: await storeMedia(name, stream, size, contentType) };
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fresh-'));
  const ext = path.extname(name) || '';
  const inPath = path.join(dir, `in${ext}`);
  const outPath = path.join(dir, `out${ext}`);
  try {
    await pipeline(stream, fs.createWriteStream(inPath));
    const result = await freshenFile(inPath, outPath, name);
    const send = result.skipped ? inPath : outPath;
    const stat = await fs.promises.stat(send);
    const url = await storeMedia(name, fs.createReadStream(send), stat.size, contentType);
    return { url, fresh: result };
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// GET /api/admanage/fresh-check — can this server rewrite video metadata (ffmpeg present)?
router.get('/fresh-check', (_req, res) => {
  const bin = ffmpegPath();
  execFile(bin, ['-version'], { windowsHide: true }, (err, stdout) => {
    res.json({ images: true, video: !err, ffmpeg: err ? null : String(stdout).split('\n')[0].slice(0, 60), error: err ? err.message.slice(0, 120) : null });
  });
});

router.post('/upload', async (req, res) => {
  try {
    const name = String(req.query.fileName || '').trim();
    const size = parseInt(req.headers['content-length'], 10);
    if (!name || !size) return res.status(400).json({ error: 'fileName and a file body are required' });
    res.json(await withFresh(name, req, size, req.headers['content-type'], req.query.fresh === '1'));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// POST /api/admanage/upload-drive?id=<library file id> — the same, straight from the Drive
// library (server to server), for browsers without the local helper
router.post('/upload-drive', async (req, res) => {
  try {
    const f = await libraryFile(String(req.query.id || ''));
    if (!f.size) throw new Error('Drive did not report the file size');
    res.json(await withFresh(f.name, f.stream, f.size, f.type, req.query.fresh === '1'));
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Newest ACTIVE ad set in the campaign, else the newest of any status. Meta IDs grow over
// time, so the largest ID is the most recently created. The list is paginated (25 by default).
async function sourceAdSet(accountId, campaignId) {
  const newest = rows => rows.filter(a => a.campaignId === campaignId)
    .sort((a, b) => (BigInt(b.adSetId) > BigInt(a.adSetId) ? 1 : -1))[0] || null;
  const list = async (filter, refresh) => {
    const rows = [];
    for (let page = 1; page < 50; page++) {
      const r = await am(`/v1/adsets?accountId=${accountId}&campaignId=${campaignId}${filter}&limit=100&page=${page}${refresh && page === 1 ? '&refresh=true' : ''}`);
      rows.push(...(r.data || []));
      if (page >= (r.pagination?.totalPages || 1)) break;
    }
    return rows;
  };
  return newest(await list('&status=ACTIVE', true)) || newest(await list('', false));
}

// POST /api/admanage/draft
// { accountId, campaignId, templateId, title, ads: [{ adName, mediaUrl }] }
// Drafts can only point at existing ad sets, so the empty ad sets are copied now (they don't spend).
router.post('/draft', async (req, res) => {
  const { accountId, campaignId, templateId, title, ads } = req.body || {};
  if (!accountId || !campaignId || !templateId || !Array.isArray(ads) || !ads.length) {
    return res.status(400).json({ error: 'accountId, campaignId, templateId and ads are required' });
  }
  if (ads.some(a => !a.adName || !a.mediaUrl)) return res.status(400).json({ error: 'every ad needs adName and mediaUrl' });
  const created = [];
  try {
    const d = await directory();
    const account = d.accounts.find(a => a.accountId === accountId);
    if (!account) throw new Error(`ad account ${accountId} is not connected in AdManage`);
    const campaign = d.campaigns.find(c => c.campaignId === campaignId && c.accountId === accountId);
    if (!campaign) throw new Error('Campaign unavailable for this account. Refresh Relaunch.');
    campaign.adSetCount = countFor(campaign);
    if (liveCounts.has(campaignId) || Number(campaign.adSetCount) + ads.length > 200) {
      campaign.adSetCount = await liveCampaignCount(accountId, campaignId).catch(() => {
        throw Error('Could not confirm capacity. Refresh the ad set count and try again.');
      });
      liveCounts.set(campaignId, {count:campaign.adSetCount, at:Date.now()});
    }
    if (campaign.adSetCount != null && Number(campaign.adSetCount) + ads.length > 200) {
      return res.status(409).json({error: campaign.campaignName + ' has ' + campaign.adSetCount +
        '/200 ad sets. This draft needs ' + ads.length + ' more. Choose another campaign or refresh campaigns.'});
    }
    const copy = d.templates.find(t => t.id === templateId);
    if (!copy?.businessId || !templateKey(copy.name) || templateKey(copy.name) !== templateKey(campaign.campaignName))
      throw new Error('Copy template unavailable for this brand and state. Refresh Relaunch.');
    // AdManage scopes the template lookup to its owner, even when reusing copy elsewhere.
    const template = (await am(`/v1/templates/ad-copy/${encodeURIComponent(copy.id)}?businessId=${encodeURIComponent(copy.businessId)}`)).data;
    if (template?.id !== copy.id || template.businessId !== copy.businessId || templateKey(template.name) !== templateKey(copy.name))
      throw new Error('The copy template changed. Refresh Relaunch before continuing.');
    const defaults = (await am(`/v1/launch-defaults?accountId=${accountId}`)).data?.defaults || {};
    if (!defaults.page) throw new Error(`no Facebook page saved in AdManage for ${account.accountName}`);
    const source = await sourceAdSet(accountId, campaignId);
    if (!source) throw new Error('the campaign has no ad set to copy');

    for (const ad of ads) {
      const r = await am('/v1/manage/duplicate-adset', {
        method: 'POST',
        body: { adSetId: source.adSetId, accountId, copyCount: 1, targetCampaignId: campaignId, newName: ad.adName,
                initialStatus: 'ACTIVE', deepCopy: false, workspaceId: account.workspaceId },
      }).catch(error => {
        throw new Error(`Copy ${created.length + 1} of ${ads.length} for "${ad.adName}" in ${campaign.campaignName} (source ${source.adSetId}) was not confirmed. ${error.message}. Check Meta before retrying.`);
      });
      const id = r.results[0].newAdSetId;
      created.push({ adName: ad.adName, adSetId: id });
      if (campaign.adSetCount != null) campaign.adSetCount = Number(campaign.adSetCount) + 1;
      if (liveCounts.has(campaignId)) liveCounts.set(campaignId, {count:campaign.adSetCount, at:Date.now()});
    }

    const draft = await am('/v1/drafts', {
      method: 'POST',
      body: {
        title: title || `${ads.length} ads from scalecases`,
        ads: ads.map((ad, i) => ({
          adName: ad.adName,
          adAccountId: accountId,
          workspaceId: account.workspaceId,
          title: template.defaultTitle,
          description: template.defaultDescription,
          cta: template.defaultCTA || 'LEARN_MORE',
          link: template.webLink,
          urlTags: template.urlTags || undefined,
          page: defaults.page,
          insta: defaults.insta,
          facebookName: defaults.facebookName || undefined,
          instaName: defaults.instaName || undefined,
          adSets: [{ value: created[i].adSetId, label: ad.adName }],
          media: [{ url: ad.mediaUrl }],
          launchPaused: false,
        })),
      },
    });
    const draftId = draft.draftId || draft.data?.id;
    if (!draftId) throw new Error('No draft ID returned. Check AdManage before retrying.');
    const draftUrl = draft.draftUrl || `https://admanage.ai/ingestDraft?draftId=${draftId}&businessId=${encodeURIComponent(accountId)}`;
    res.json({ draftId, draftUrl, source: { id: source.adSetId, name: source.name, status: source.status }, adSets: created });
  } catch (e) {
    // Ad sets already copied stay on Meta (empty, so they don't spend); report them so they can be reused or deleted
    res.status(502).json({ error: e.message, adSets: created });
  }
});

export default router;
