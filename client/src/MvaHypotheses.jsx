import { useEffect, useMemo, useState } from 'react';
import { HYPOTHESES_NOTE, applyResolved, countsLine, createHypothesesApi, entryTitle, normalizeList, outcomeLabel, reasonProblem } from './mvaHypotheses.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const CELL = { padding: 6, borderBottom: '1px solid var(--border)', verticalAlign: 'top' };
// Text columns wrap so Approve/Correct stay on screen (the page's tables default to nowrap).
const WRAP = { ...CELL, whiteSpace: 'normal', overflowWrap: 'anywhere' };
const TAG = { display: 'inline-block', whiteSpace: 'nowrap', marginLeft: 6, padding: '0 6px', borderRadius: 6, border: '1px solid #f59e0b', color: '#f59e0b', fontSize: 11 };
const BUTTON = { padding: '4px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', fontSize: 12, cursor: 'pointer' };

// The page footer: always rendered as the last section of the Mva Ads Bot tab. The open list is
// always expanded; only the resolved library collapses. Never changes any Kill/Watch/Keep call.
export default function MvaHypotheses({ api, initial = null }) {
  const client = useMemo(() => api || createHypothesesApi(BASE), [api]);
  const [list, setList] = useState(() => (initial ? normalizeList(initial) : { open: [], resolved: [] }));
  const [loaded, setLoaded] = useState(Boolean(initial));
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(null);
  const [showResolved, setShowResolved] = useState(false);

  async function load() {
    try {
      setList(normalizeList(await client.list()));
      setError('');
    } catch (err) {
      setError(err.message || 'Hypotheses could not be loaded.');
    } finally {
      setLoaded(true);
    }
  }
  useEffect(() => {
    if (!initial) load();
    const timer = setInterval(load, 180000);
    return () => clearInterval(timer);
  }, []);

  async function act(entry, kind) {
    if (kind === 'correct' && reasonProblem(text)) return;
    setBusy(entry.id);
    try {
      const body = kind === 'approve' ? await client.approve(entry.id) : await client.correct(entry.id, text);
      setList(current => applyResolved(current, body.entry));
      setEditing(null);
      setText('');
      setError('');
    } catch (err) {
      setError(err.message || 'Could not be saved.');
    } finally {
      setBusy(null);
    }
  }

  const counts = normalizeList(list).counts;
  return (
    <footer data-testid="mva-hypotheses" style={{ marginTop: 24, padding: 12, border: '1px solid var(--border)', borderRadius: 8 }}>
      <h2 style={{ fontSize: 15, marginBottom: 4 }}>Hypotheses (unverified) <span style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 400 }}>{countsLine(counts)}</span></h2>
      <p style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 8 }}>{HYPOTHESES_NOTE} Approve confirms a guess; Correct records the real reason. Both move it to the Resolved library.</p>
      {error && <p role="alert" style={{ color: '#fb9292', fontSize: 12, marginBottom: 8 }}>{error}</p>}
      {loaded && list.open.length === 0 && <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>No open hypotheses.</p>}
      {list.open.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table data-testid="hypotheses-open" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                {['Ad set', 'What changed', 'Guessed reason', 'When (PT)', ''].map(label => <th key={label} style={{ ...CELL, textAlign: 'left', whiteSpace: 'nowrap' }}>{label}</th>)}
              </tr>
            </thead>
            <tbody>
              {list.open.map(entry => (
                <tr key={entry.id} data-testid="hypothesis-row">
                  <td style={{ ...WRAP, minWidth: 220 }}>
                    <div>{entryTitle(entry)}</div>
                    <div style={{ color: 'var(--text-muted)' }}>{[entry.state, entry.campaignName, entry.accountName].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td style={{ ...CELL, whiteSpace: 'nowrap' }}>{entry.changeText}</td>
                  <td style={{ ...WRAP, minWidth: 320 }}>
                    {entry.guess?.text}<span style={TAG}>unverified</span>
                    {entry.botAction?.action && <div style={{ color: 'var(--text-muted)' }}>Bot call then: {entry.botAction.action} ({entry.botAction.source})</div>}
                  </td>
                  <td style={{ ...CELL, whiteSpace: 'nowrap' }}>{entry.detectedAtPt}</td>
                  <td style={{ ...CELL, whiteSpace: 'nowrap' }}>
                    {editing === entry.id ? (
                      <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                        <input aria-label="Actual reason" autoFocus value={text} maxLength={500} placeholder="Actual reason" onChange={event => setText(event.target.value)}
                          style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', minWidth: 200, fontSize: 12 }} />
                        <button type="button" style={BUTTON} disabled={busy === entry.id || Boolean(reasonProblem(text))} onClick={() => act(entry, 'correct')}>Save</button>
                        <button type="button" style={BUTTON} onClick={() => { setEditing(null); setText(''); }}>Cancel</button>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" style={{ ...BUTTON, borderColor: '#82d9a2' }} disabled={busy === entry.id} onClick={() => act(entry, 'approve')}>Approve</button>
                        <button type="button" style={BUTTON} disabled={busy === entry.id} onClick={() => { setEditing(entry.id); setText(''); }}>Correct</button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ marginTop: 12 }}>
        <button type="button" data-testid="resolved-toggle" style={BUTTON} onClick={() => setShowResolved(value => !value)} aria-expanded={showResolved}>
          {showResolved ? '▾' : '▸'} Resolved library ({list.resolved.length})
        </button>
        {showResolved && (
          <div style={{ overflowX: 'auto', marginTop: 8 }}>
            {list.resolved.length === 0 && <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>Nothing resolved yet. Approved and corrected guesses collect here as a record of why changes get made.</p>}
            {list.resolved.length > 0 && (
              <table data-testid="hypotheses-resolved" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr>{['Ad set', 'What changed', 'Guess', 'Outcome', 'By / when (PT)'].map(label => <th key={label} style={{ ...CELL, textAlign: 'left' }}>{label}</th>)}</tr>
                </thead>
                <tbody>
                  {list.resolved.map(entry => (
                    <tr key={entry.id}>
                      <td style={{ ...WRAP, minWidth: 220 }}>{entryTitle(entry)}<div style={{ color: 'var(--text-muted)' }}>{entry.detectedAtPt}</div></td>
                      <td style={CELL}>{entry.changeText}</td>
                      <td style={{ ...WRAP, minWidth: 260, color: 'var(--text-muted)' }}>{entry.guess?.text}</td>
                      <td style={{ ...WRAP, minWidth: 220, color: entry.resolution?.outcome === 'approved' ? '#82d9a2' : '#f59e0b' }}>{outcomeLabel(entry)}</td>
                      <td style={{ ...CELL, whiteSpace: 'nowrap' }}>{entry.resolution?.by} · {entry.resolution?.atPt}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </footer>
  );
}
