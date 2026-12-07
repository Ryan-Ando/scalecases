import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mvaRoot } from './store.js';

const DEFAULT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config.default.json');

function merge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra === undefined ? base : extra;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    out[key] = base && typeof base[key] === 'object' && !Array.isArray(base[key]) && typeof value === 'object' && !Array.isArray(value)
      ? merge(base[key], value)
      : value;
  }
  return out;
}

export function loadConfig({ dir } = {}) {
  const defaults = JSON.parse(fs.readFileSync(DEFAULT_PATH, 'utf8'));
  const overridePath = path.join(dir || mvaRoot(), 'config.override.json');
  try {
    const extra = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
    const config = merge(defaults, extra);
    config.override = overridePath;
    return config;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      defaults.overrideError = error.message;
    }
    return defaults;
  }
}
