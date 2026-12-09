// Shared setup for the feedback route tests: the same mount shape as server/index.js (/api behind
// requireLogin, auth routes, then the feedback router) on a throwaway port and data folder.
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import authRoutes, { requireLogin } from '../routes/auth.js';
import { createFeedbackRouter, createFileStore } from '../mva/feedback.js';

export const ROW = {
  adsetId: '120256102579640558',
  adId: null,
  adsetName: '0328-Red PR-1-img',
  campaignId: '120252481002000558',
  campaignName: 'Test NC',
  state: 'nc',
  botAction: 'Kill',
  botReason: '$406 spent with 0 Hyros leads',
  metrics: { spend3d: 406.08, hyrosLeads3d: 0, cpl3d: null, cpl5d: 120, cpl30d: 150, spend30d: 900 },
};

export async function boot({ password = 'pw-for-tests', store, now, newId } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mva-feedback-'));
  const file = path.join(dir, 'mva-bot', 'feedback.jsonl');
  const previous = process.env.APP_PASSWORD;
  if (password) process.env.APP_PASSWORD = password; else delete process.env.APP_PASSWORD;
  const app = express();
  app.use(express.json());
  app.use('/api', requireLogin);
  app.use('/api/auth', authRoutes);
  app.use('/api/mva/feedback', createFeedbackRouter({ store: store || createFileStore(file), now, newId }));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let token = '';
  if (password) {
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }),
    });
    token = (await login.json()).token;
  }
  const call = (method, url, body, headers = {}) => fetch(`${base}/api/mva/feedback${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    file, dir, call, base,
    async close() {
      await new Promise(resolve => server.close(resolve));
      if (previous === undefined) delete process.env.APP_PASSWORD; else process.env.APP_PASSWORD = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
