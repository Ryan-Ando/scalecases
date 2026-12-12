import { RULE_VERSION } from './actions.js';
import path from 'path';
import { mvaRoot, readJson, writeJson } from './store.js';
import { inRefreshWindow, pacificClock, slotFor, TZ } from './time.js';

export function dashboardNeedsCatchup(dashboard, status) {
  if (!dashboard || dashboard.ready === false) return true;
  if (dashboard.ruleVersion && dashboard.ruleVersion !== RULE_VERSION) return true;
  if (status && status.ok === false) return true;
  return false;
}

export function createMvaSchedule({
  run, load = () => ({}), save = () => {}, now = () => new Date(), enabled = () => true,
  gate = async () => ({ wait: false }), needsCatchup = () => false, log = console,
} = {}) {
  const state = {
    lastSlot: null, lastSuccessAt: null, lastError: null, nextRetryAt: 0, attempts: 0,
    ...load(), running: false,
  };
  let bootPending = true;

  async function tick() {
    if (!enabled() || state.running) return;
    const current = now();
    if (current.getTime() < state.nextRetryAt) return;
    const clock = pacificClock(current);
    let key = slotFor(current);
    let boot = false;
    if (bootPending && inRefreshWindow(current)) {
      bootPending = false;
      boot = needsCatchup();
    }
    if (!key && inRefreshWindow(current) && state.lastSuccessAt && current.getTime() - new Date(state.lastSuccessAt).getTime() >= 2 * 60 * 60 * 1000) {
      key = `${clock.date}Tcatchup`;
    }
    if (boot && !key) key = `${clock.date}Tboot`;
    if (!key || (state.lastSlot === key && !boot)) return;
    state.running = true;
    try {
      const gateResult = await gate();
      if (gateResult?.wait) {
        state.attempts += 1;
        state.lastError = gateResult.reason || 'postponed';
        if (state.attempts >= 3) {
          state.lastSlot = key;
          state.attempts = 0;
          state.nextRetryAt = 0;
        } else {
          state.nextRetryAt = current.getTime() + 15 * 60 * 1000;
        }
        return;
      }
      const result = await run(current);
      if (result && result.ok === false) {
        throw new Error(result.error || result.reason || 'refresh failed');
      }
      state.lastSlot = key;
      state.lastSuccessAt = now().toISOString();
      state.lastError = null;
      state.nextRetryAt = 0;
      state.attempts = 0;
    } catch (error) {
      state.attempts += 1;
      state.lastError = error.message;
      if (state.attempts >= 3) {
        state.lastSlot = key;
        state.attempts = 0;
        state.nextRetryAt = 0;
      } else {
        state.nextRetryAt = current.getTime() + 15 * 60 * 1000;
      }
      log.error('[mva]', error.message);
    } finally {
      state.running = false;
      try { save({ ...state, running: false }); } catch (error) { log.error('[mva] checkpoint', error.message); }
    }
  }

  return {
    tick,
    status: () => ({ ...state, enabled: enabled(), timezone: TZ, slots: '07,09,11,13,15,17,19,21,23' }),
  };
}

export async function facebookQuiet() {
  try {
    const { internalAuthHeaders } = await import('../routes/auth.js');
    const port = process.env.PORT || 3001;
    const response = await fetch(`http://127.0.0.1:${port}/api/facebook/stats`, {
      method: 'GET',
      headers: internalAuthHeaders(),
    });
    if (!response.ok) return { wait: true, reason: `facebook stats ${response.status}` };
    const body = await response.json();
    const cooling = [...Object.values(body.cooldowns || {}), ...Object.values(body.appCooldowns || {})]
      .some(until => until > Date.now());
    if ((body.queueDepth || 0) > 0 || cooling) return { wait: true, reason: 'facebook queue or cooldown' };
    return { wait: false };
  } catch (error) {
    return { wait: true, reason: error.message };
  }
}

let started = false;
let active = null;

export function startMvaSchedule({ run, gate = facebookQuiet, enabled = () => process.env.MVA_ENABLED !== '0' } = {}) {
  if (started) return active;
  started = true;
  const file = path.join(mvaRoot(), 'schedule.json');
  active = createMvaSchedule({
    run, gate, enabled,
    load: () => readJson(file, {}),
    save: (state) => writeJson(file, state),
    needsCatchup: () => dashboardNeedsCatchup(
      readJson(path.join(mvaRoot(), 'dashboard.json'), null),
      readJson(path.join(mvaRoot(), 'status.json'), null),
    ),
  });
  void active.tick().catch(error => console.error('[mva]', error.message));
  const timer = setInterval(() => { void active.tick().catch(error => console.error('[mva]', error.message)); }, 60_000);
  timer.unref();
  console.log('[mva] scheduler started: every 2 hours 07:00–23:00 America/Los_Angeles');
  return active;
}
