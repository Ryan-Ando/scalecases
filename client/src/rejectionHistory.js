import { creativeKey } from './creativeMatching.js';

function key(name) {
  return creativeKey(name).replace(/(?:[- ]+(?:copy(?: [0-9]+)?|test))+$/i, '').trim();
}

export function rejectionIndex(ads) {
  const index = new Map();
  for (const ad of ads) {
    const k = key(ad.name);
    if (!k) continue;
    if (!index.has(k)) index.set(k, []);
    index.get(k).push(ad);
  }
  return (name, file) => [...new Set([...(index.get(key(name)) || []), ...(index.get(key(file)) || [])])];
}
