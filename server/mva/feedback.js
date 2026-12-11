// Levi's free-text feedback on individual ads and ad sets, written from the MVA dashboard's row
// menu and read back by Mva Ads Bot during its analysis runs.
//
// Append-only: there is no update or delete route and the store has no update or delete method.
// Storage is one JSON object per line in DATA_DIR/mva-bot/feedback.jsonl. DATA_DIR is the Render
// persistent disk (render.yaml mounts /var/data), the same place dashboard.json and status.json
// already live, so entries survive deploys and restarts.
//
// This module only stores text. It never calls Meta, Hyros, GHL, Sheets or the refresh pipeline.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import { mvaRoot } from './store.js';

export const MAX_TEXT = 2000;
export const MAX_NAME = 300;
export const MAX_ID = 64;
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 500;
export const TAGS = ['good', 'bad', 'disagree'];
export const ACTIONS = ['Kill', 'Cut 20%', 'Watch', 'Scale hard', 'Scale', 'Keep'];
export const METRIC_KEYS = ['spend3d', 'hyrosLeads3d', 'cpl3d', 'cpl5d', 'cpl30d', 'spend30d'];

// ── Store ─────────────────────────────────────────────────────────────────────────────────────
// A store is { append(entry), list() } where list() returns every entry, oldest first. Swap in a
// different one (Postgres, a sheet...) through createFeedbackRouter({ store }).
export function createFileStore(resolveFile) {
  const fileOf = typeof resolveFile === 'function' ? resolveFile : () => resolveFile;
  return {
    kind: 'file',
    file: () => fileOf(),
    append(entry) {
      const file = fileOf();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, 'a');   // append mode: existing lines are never rewritten
      try {
        fs.writeSync(fd, `${JSON.stringify(entry)}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
    list() {
      let raw;
      try {
        raw = fs.readFileSync(fileOf(), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      const out = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { /* a torn or hand-edited line is skipped */ }
      }
      return out;
    },
  };
}

export const defaultFile = () => path.join(mvaRoot(), 'feedback.jsonl');

// ── Validation ────────────────────────────────────────────────────────────────────────────────
function cleanString(value, max) {
  if (value == null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).trim();
  if (!text) return null;
  return text.length > max ? undefined : text;
}

function cleanId(value) {
  const text = cleanString(value, MAX_ID);
  return text === undefined || (text !== null && !/^[\w.:-]+$/.test(text)) ? undefined : text;
}

// Returns { entry } on success (without id/createdAt) or { error } with a message for the client.
export function validateFeedback(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Send a JSON object.' };

  if (typeof body.text !== 'string') return { error: 'text is required.' };
  const text = body.text.trim();
  if (!text) return { error: 'text is required.' };
  if (text.length > MAX_TEXT) return { error: `text is too long (${text.length} of ${MAX_TEXT} characters).` };

  const adsetId = cleanId(body.adsetId);
  if (!adsetId) return { error: 'adsetId is required (letters, digits, . _ : - only, up to 64 characters).' };
  const adId = cleanId(body.adId);
  if (adId === undefined) return { error: 'adId is not a valid id.' };

  let tag = null;
  if (body.tag != null && body.tag !== '') {
    tag = String(body.tag).toLowerCase();
    if (!TAGS.includes(tag)) return { error: `tag must be one of ${TAGS.join(', ')}.` };
  }

  let botAction = null;
  if (body.botAction != null && body.botAction !== '') {
    botAction = ACTIONS.find(action => action.toLowerCase() === String(body.botAction).toLowerCase()) || undefined;
    if (!botAction) return { error: `botAction must be one of ${ACTIONS.join(', ')}.` };
  }

  const strings = {};
  for (const key of ['adsetName', 'adName', 'campaignName', 'botReason']) {
    const value = cleanString(body[key], key === 'botReason' ? 500 : MAX_NAME);
    if (value === undefined) return { error: `${key} is too long or not text.` };
    strings[key] = value;
  }
  const campaignId = cleanId(body.campaignId);
  if (campaignId === undefined) return { error: 'campaignId is not a valid id.' };
  const state = cleanString(body.state, 8);
  if (state === undefined) return { error: 'state is too long or not text.' };

  const metrics = {};
  const given = body.metrics && typeof body.metrics === 'object' && !Array.isArray(body.metrics) ? body.metrics : {};
  for (const key of METRIC_KEYS) {
    const value = given[key];
    metrics[key] = typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  return {
    entry: {
      scope: adId ? 'ad' : 'adset',
      text,
      tag,
      adsetId,
      adId,
      adsetName: strings.adsetName,
      adName: strings.adName,
      name: strings.adName || strings.adsetName,
      campaignId,
      campaignName: strings.campaignName,
      state: state ? state.toUpperCase() : null,
      botAction,
      botReason: strings.botReason,
      metrics,
    },
  };
}

// ── Listing ───────────────────────────────────────────────────────────────────────────────────
export function parseQuery(query) {
  const filter = { adsetId: null, adId: null, since: null, limit: DEFAULT_LIMIT };
  if (query.adsetId != null && query.adsetId !== '') filter.adsetId = String(query.adsetId);
  if (query.adId != null && query.adId !== '') filter.adId = String(query.adId);
  if (query.since != null && query.since !== '') {
    const when = new Date(String(query.since));
    if (Number.isNaN(when.getTime())) return { error: 'since must be an ISO date or timestamp.' };
    filter.since = when.getTime();
  }
  if (query.limit != null && query.limit !== '') {
    const limit = Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1) return { error: 'limit must be a positive integer.' };
    filter.limit = Math.min(limit, MAX_LIMIT);
  }
  return { filter };
}

export function selectEntries(entries, filter) {
  const matched = entries
    .filter(entry => (!filter.adsetId || entry.adsetId === filter.adsetId)
      && (!filter.adId || entry.adId === filter.adId)
      && (filter.since == null || Date.parse(entry.createdAt) >= filter.since))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  return { total: matched.length, entries: matched.slice(0, filter.limit) };
}

// ── Router ────────────────────────────────────────────────────────────────────────────────────
export function createFeedbackRouter({
  store = createFileStore(defaultFile),
  now = () => new Date(),
  newId = () => crypto.randomUUID(),
} = {}) {
  const router = Router();

  router.post('/', (req, res) => {
    const result = validateFeedback(req.body);
    if (result.error) return res.status(400).json({ ok: false, error: result.error });
    const entry = { id: newId(), createdAt: now().toISOString(), ...result.entry };
    try {
      store.append(entry);
    } catch (error) {
      console.error('[mva] feedback write failed', error.message);
      return res.status(500).json({ ok: false, error: 'Feedback could not be saved.' });
    }
    res.status(201).json({ ok: true, entry });
  });

  router.get('/', (req, res) => {
    const parsed = parseQuery(req.query);
    if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error });
    let entries;
    try {
      entries = store.list();
    } catch (error) {
      console.error('[mva] feedback read failed', error.message);
      return res.status(500).json({ ok: false, error: 'Feedback could not be read.' });
    }
    const picked = selectEntries(entries, parsed.filter);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      count: picked.entries.length,
      total: picked.total,
      limit: parsed.filter.limit,
      entries: picked.entries,
    });
  });

  return router;
}

export default createFeedbackRouter();
