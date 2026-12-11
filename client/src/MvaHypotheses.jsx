import { useEffect, useMemo, useRef, useState } from 'react';
import { DICTATION_UNSUPPORTED_TOOLTIP, useSpeechToText } from './useSpeechToText.js';
import { HYPOTHESES_NOTE, applyResolved, countsLine, createHypothesesApi, entryTitle, filterUnverifiedHypotheses, normalizeList, outcomeLabel, reasonProblem } from './mvaHypotheses.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const CELL = { padding: 6, borderBottom: '1px solid var(--border)', verticalAlign: 'top' };
// Text columns wrap so Approve/Correct stay on screen (the page's tables default to nowrap).
const WRAP = { ...CELL, whiteSpace: 'normal', overflowWrap: 'anywhere' };
const TAG = { display: 'inline-block', whiteSpace: 'nowrap', marginLeft: 6, padding: '0 6px', borderRadius: 6, border: '1px solid #f59e0b', color: '#f59e0b', fontSize: 11 };
const BUTTON = { padding: '4px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', fontSize: 12, cursor: 'pointer' };
const DICTATE_PULSE = '@keyframes mva-dictate-pulse { 0% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.75); } 100% { opacity: 1; transform: scale(1); } }';

// Mic / dictate toggle shown beside the "Actual reason" input of the Correct form.
export function DictateButton({ supported, listening, onToggle }) {
  if (!supported) {
    return (
      <button type="button" data-testid="dictate-button" disabled aria-disabled="true" title={DICTATION_UNSUPPORTED_TOOLTIP} aria-label={DICTATION_UNSUPPORTED_TOOLTIP}
        style={{ ...BUTTON, opacity: 0.5, cursor: 'not-allowed', whiteSpace: 'nowrap' }}>🎙 Dictate</button>
    );
  }
  return (
    <button type="button" data-testid="dictate-button" onClick={onToggle} aria-pressed={listening}
      title={listening ? 'Stop dictation' : 'Dictate the reason with your voice'}
      style={{ ...BUTTON, whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 6, ...(listening ? { borderColor: '#ef4444', color: '#fb9292' } : {}) }}>
      {listening ? (
        <>
          <style>{DICTATE_PULSE}</style>
          <span data-testid="dictate-indicator" aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: '#ef4444', display: 'inline-block', animation: 'mva-dictate-pulse 1s ease-in-out infinite' }} />
          Listening… Stop
        </>
      ) : '🎙 Dictate'}
    </button>
  );
}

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
  const textRef = useRef('');
  textRef.current = text;
  const dictation = useSpeechToText({ getValue: () => textRef.current, onChange: next => { textRef.current = next; setText(next); }, maxLength: 500 });
  const stopDictation = dictation.stop;
  // Closing the Correct form (Cancel, Save, or opening another row) always releases the mic.
  useEffect(() => { if (editing === null) stopDictation(); }, [editing, stopDictation]);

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
    // Stop first so words still being heard (interim) are committed before the reason is read.
    dictation.stop();
    const reason = kind === 'correct' ? textRef.current : text;
    if (kind === 'correct' && reasonProblem(reason)) return;
    setBusy(entry.id);
    try {
      const body = kind === 'approve' ? await client.approve(entry.id) : await client.correct(entry.id, reason);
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

  // Unverified list without the Kill agreements (Levi turned it off and the bot had called Kill).
  // The header count, category counts, rows and empty state all use this filtered list.
  const openShown = useMemo(() => filterUnverifiedHypotheses(list.open), [list.open]);
  const counts = normalizeList({ open: openShown, resolved: list.resolved }).counts;
  return (
    <footer data-testid="mva-hypotheses" style={{ marginTop: 24, padding: 12, border: '1px solid var(--border)', borderRadius: 8 }}>
      <h2 style={{ fontSize: 15, marginBottom: 4 }}>Hypotheses (unverified) <span style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 400 }}>{countsLine(counts)}</span></h2>
      <p style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 8 }}>{HYPOTHESES_NOTE} Approve confirms a guess; Correct records the real reason. Both move it to the Resolved library.</p>
      {error && <p role="alert" style={{ color: '#fb9292', fontSize: 12, marginBottom: 8 }}>{error}</p>}
      {loaded && openShown.length === 0 && <p style={{ color: 'var(--text-muted)', fontSize: 12 }}>No open hypotheses.</p>}
      {openShown.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table data-testid="hypotheses-open" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                {['Ad set', 'What changed', 'Guessed reason', 'When (PT)', ''].map(label => <th key={label} style={{ ...CELL, textAlign: 'left', whiteSpace: 'nowrap' }}>{label}</th>)}
              </tr>
            </thead>
            <tbody>
              {openShown.map(entry => (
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
                      <>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                        <input aria-label="Actual reason" autoFocus value={dictation.listening && dictation.interim ? dictation.preview.slice(0, 500) : text} maxLength={500} placeholder="Actual reason" onChange={event => { textRef.current = event.target.value; setText(event.target.value); }}
                          style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', minWidth: 200, fontSize: 12 }} />
                        <DictateButton supported={dictation.supported} listening={dictation.listening} onToggle={dictation.toggle} />
                        <button type="button" style={BUTTON} disabled={busy === entry.id || Boolean(reasonProblem(dictation.listening && dictation.interim ? dictation.preview : text))} onClick={() => act(entry, 'correct')}>Save</button>
                        <button type="button" style={BUTTON} onClick={() => { dictation.stop(); setEditing(null); setText(''); }}>Cancel</button>
                      </div>
                      {dictation.listening && (
                        <div data-testid="dictate-status" aria-live="polite" style={{ color: '#fb9292', fontSize: 11, marginTop: 4, whiteSpace: 'normal', maxWidth: 360 }}>
                          Listening…{dictation.interim ? ` “${dictation.interim}”` : ' speak the reason, then click Stop.'}
                        </div>
                      )}
                      {dictation.error && <div role="alert" data-testid="dictate-error" style={{ color: '#fb9292', fontSize: 11, marginTop: 4, whiteSpace: 'normal', maxWidth: 360 }}>{dictation.error}</div>}
                      </>
                    ) : (
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" style={{ ...BUTTON, borderColor: '#82d9a2' }} disabled={busy === entry.id} onClick={() => act(entry, 'approve')}>Approve</button>
                        <button type="button" style={BUTTON} disabled={busy === entry.id} onClick={() => { dictation.stop(); dictation.clearError(); setEditing(entry.id); setText(''); }}>Correct</button>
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
