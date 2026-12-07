const STATES = 'AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC'.split(' ');
const STATE_SET = new Set(STATES);

export function extractState(campaignName) {
  const tokens = String(campaignName || '').trim().split(/[-–—\s_/|]+/);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i].toUpperCase();
    if (STATE_SET.has(token)) return token;
  }
  return null;
}

export function extractBrand(campaignName) {
  const tokens = String(campaignName || '').toUpperCase().split(/[-–—\s_/|]+/);
  if (tokens.includes('HALO')) return 'Halo';
  if (tokens.includes('BULKTIDE')) return 'Bulktide';
  return 'LSS';
}

export function creativeKey(value) {
  let name = String(value || '').normalize('NFKC').trim().replace(/\.(png|jpe?g|webp|gif|mp4|mov|webm)$/i, '');
  name = name.replace(/\bLSS[ _-]*([A-Za-z]{2})\b/gi, (all, state) => STATE_SET.has(state.toUpperCase()) ? '' : all);
  name = name.replace(/\b([A-Za-z]{2})[ _-]+LSS\b/gi, (all, state) => STATE_SET.has(state.toUpperCase()) ? '' : all);
  return name.split(/[-–—]+/).map(s => s.trim()).filter(s => s && !STATE_SET.has(s.toUpperCase())).join('-').replace(/\s+/g, ' ').toLowerCase();
}

export function driveFileUrl(id) {
  return id ? `https://drive.google.com/file/d/${id}/view` : null;
}

export function driveFolderUrl(id) {
  return id ? `https://drive.google.com/drive/folders/${id}` : null;
}

export function matchCreatives(ads, files) {
  const byKey = new Map();
  for (const file of files || []) {
    const key = creativeKey(file.name);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(file);
  }
  const out = {};
  for (const ad of ads || []) {
    const key = creativeKey(ad.name);
    const candidates = byKey.get(key) || [];
    const state = (ad.state || '').toUpperCase();
    const file = candidates.find(item => (item.state || '').toUpperCase() === state) || candidates[0] || null;
    out[ad.id] = file
      ? { fileId: file.driveId || file.id, name: file.name, url: driveFileUrl(file.driveId || file.id), matched: true }
      : { fileId: null, name: null, url: null, matched: false };
  }
  return out;
}
