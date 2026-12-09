// Manual "Refresh data" for the Mva Ads Bot tab.
// POST starts the server's normal refresh and returns at once; the status endpoint is
// polled until the run ends, then the dashboard is reloaded.
export const POLL_MS = 7000;
export const MAX_WAIT_MS = 15 * 60 * 1000;
const POLL_FAILURES_ALLOWED = 3;

export const IDLE = { phase: 'idle', message: '' };

const sleepFor = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function readJson(response) {
  try { return await response.json(); } catch { return {}; }
}

function problemText(response, body) {
  if (response.status === 401) return 'You are signed out. Reload the page and sign in again.';
  return body?.error || body?.reason || `The server answered ${response.status}.`;
}

// post(): () => Promise<Response> for POST /api/mva/refresh.
// getStatus(): () => Promise<object> for GET /api/mva/status.
// reload(): () => Promise<void> re-reads the dashboard, audit and status.
// follow: true skips the POST and only waits for a run that is already going.
export async function runRefreshFlow({
  post, getStatus, reload, onChange = () => {}, sleep = sleepFor,
  pollMs = POLL_MS, maxWaitMs = MAX_WAIT_MS, follow = false,
}) {
  let note = '';
  if (!follow) {
    onChange({ phase: 'starting', message: 'Refreshing…' });
    let response;
    try {
      response = await post();
    } catch (error) {
      const result = { phase: 'error', message: `Refresh could not start: ${error.message || 'network error'}` };
      onChange(result);
      return result;
    }
    const body = await readJson(response);
    if (response.status === 429) {
      const seconds = Number(body.retryAfterSeconds) || 0;
      note = seconds > 0 ? `A refresh just ran. You can start another in ${seconds} s.` : 'A refresh just ran. Try again shortly.';
      await reload().catch(() => {});
      const result = { phase: 'cooldown', message: note };
      onChange(result);
      return result;
    }
    if (response.status === 409) {
      note = 'A refresh was already running. Waiting for it to finish.';
    } else if (!response.ok) {
      const result = { phase: 'error', message: `Refresh could not start: ${problemText(response, body)}` };
      onChange(result);
      return result;
    }
  }

  onChange({ phase: 'running', message: note || 'Refreshing…' });
  let waited = 0;
  let failures = 0;
  let last = null;
  for (;;) {
    await sleep(pollMs);
    waited += pollMs;
    try {
      last = await getStatus();
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= POLL_FAILURES_ALLOWED) {
        const result = { phase: 'error', message: `Lost contact with the server while refreshing: ${error.message || 'network error'}` };
        onChange(result);
        return result;
      }
      continue;
    }
    if (!last?.running) break;
    if (waited >= maxWaitMs) {
      const result = { phase: 'error', message: 'The refresh is still running after 15 minutes. Check back later; the dashboard shows the last finished data.' };
      onChange(result);
      return result;
    }
  }

  await reload().catch(() => {});
  if (last?.lastError) {
    const result = { phase: 'error', message: `Refresh failed: ${String(last.lastError).slice(0, 200)}` };
    onChange(result);
    return result;
  }
  const result = { phase: 'done', message: '' };
  onChange(result);
  return result;
}

// What the button and its note should show.
export function refreshView({ flow = IDLE, status } = {}) {
  const serverBusy = Boolean(status?.running);
  const busy = flow.phase === 'starting' || flow.phase === 'running' || serverBusy;
  return {
    busy,
    disabled: busy,
    label: busy ? 'Refreshing…' : 'Refresh data',
    message: flow.phase === 'error' || flow.phase === 'cooldown' ? flow.message : (busy ? 'Pulling Meta and Hyros. This can take a few minutes.' : ''),
    tone: flow.phase === 'error' ? 'error' : (flow.phase === 'cooldown' ? 'warn' : 'neutral'),
  };
}

// "Updated Dec 8, 3:27 PM PT · 4 min ago", or '' when there is no pull yet.
export function updatedLine(at, now, { formatPt, relativeAge }) {
  if (!at) return '';
  const when = formatPt(at);
  if (!when) return '';
  return `Updated ${when} · ${relativeAge(at, now)}`;
}
