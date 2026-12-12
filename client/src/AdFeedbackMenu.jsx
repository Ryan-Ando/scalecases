import { useEffect, useMemo, useRef, useState } from 'react';
import { FEEDBACK_MAX, TAGS, buildFeedbackPayload, createFeedbackApi, formatWhen, tagLabel, textProblem } from './adFeedback.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const ACTION_COLOR = { Kill: '#fb9292', 'Cut 20%': '#ff9157', 'Scale hard': '#82d9a2', Watch: '#f59e0b', Scale: '#82d9a2', Keep: '#a3afc0' };
const PANEL_WIDTH = 360;
const PANEL_MAX = 460;

function money(value) {
  return value == null || Number.isNaN(Number(value)) ? '—' : `$${Math.round(Number(value)).toLocaleString('en-US')}`;
}

// Name on the left, "⋯" menu on the right. Used inside the name cell of an ad set row or an ad row.
export function WithFeedbackMenu({ row, ad = null, children }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
      <div style={{ minWidth: 0 }}>{children}</div>
      <AdFeedbackMenu row={row} ad={ad} />
    </div>
  );
}

// `initialOpen` and `initialNotes` exist for the tests and the preview page; the dashboard passes neither.
export default function AdFeedbackMenu({ row, ad = null, api, initialOpen = false, initialNotes = null }) {
  const client = useMemo(() => api || createFeedbackApi(BASE), [api]);
  const [open, setOpen] = useState(initialOpen);
  const [text, setText] = useState('');
  const [tag, setTag] = useState(null);
  const [notes, setNotes] = useState(initialNotes);
  const [notesError, setNotesError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);   // { ok, message }
  const [pos, setPos] = useState({ top: 40, left: 40, maxHeight: PANEL_MAX });
  const button = useRef(null);
  const panel = useRef(null);

  const adsetId = row.id;
  const adId = ad?.id || null;
  const label = ad ? ad.name : row.name;
  const windows = ad?.windows || row.windows || {};
  const problem = textProblem(text);

  function toggle(event) {
    event.stopPropagation();   // the row itself toggles its ads on click
    if (!open && button.current) {
      const rect = button.current.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - 8));
      const below = window.innerHeight - rect.bottom - 14;
      const above = rect.top - 14;
      // Open downward unless there is clearly more room above; either way keep the panel on screen.
      setPos(below >= 340 || below >= above
        ? { left, top: rect.bottom + 6, maxHeight: Math.max(200, Math.min(PANEL_MAX, below)) }
        : { left, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(200, Math.min(PANEL_MAX, above)) });
    }
    setOpen(value => !value);
    setResult(null);
  }

  // Past notes load when the menu opens.
  useEffect(() => {
    if (!open || notes !== null) return undefined;
    let cancelled = false;
    client.list({ adsetId, adId })
      .then(entries => { if (!cancelled) { setNotes(entries); setNotesError(''); } })
      .catch(error => { if (!cancelled) { setNotes([]); setNotesError(error.message || 'Past notes could not be loaded.'); } });
    return () => { cancelled = true; };
  }, [open, notes, client, adsetId, adId]);

  // Click outside or Escape closes it.
  useEffect(() => {
    if (!open) return undefined;
    const away = event => {
      if (panel.current?.contains(event.target) || button.current?.contains(event.target)) return;
      setOpen(false);
    };
    const escape = event => { if (event.key === 'Escape') { event.preventDefault(); setOpen(false); } };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  async function submit(event) {
    event.preventDefault();
    if (problem || busy) return;
    setBusy(true);
    setResult(null);
    try {
      const saved = await client.add(buildFeedbackPayload({ row, ad, text, tag }));
      setNotes(current => [saved, ...(current || [])]);
      setText('');
      setTag(null);
      setResult({ ok: true, message: 'Saved. The bot reads it on its next analysis run.' });
    } catch (error) {
      setResult({ ok: false, message: `Not saved: ${error.message || 'the server could not be reached.'}` });
    } finally {
      setBusy(false);
    }
  }

  const muted = { color: 'var(--text-muted)' };
  const chosen = tagLabel(tag);

  return (
    <div onClick={event => event.stopPropagation()} style={{ flex: 'none' }}>
      <button
        ref={button}
        type="button"
        aria-label={`Options for ${label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Feedback on this ad"
        onClick={toggle}
        style={{
          background: open ? 'var(--surface)' : 'transparent', border: '1px solid var(--border)', borderRadius: 6,
          color: 'var(--text)', cursor: 'pointer', fontSize: 14, lineHeight: 1, padding: '2px 7px',
        }}
      >⋯</button>
      {open && (
        <div
          ref={panel}
          role="dialog"
          aria-label={`Feedback on ${label}`}
          style={{
            position: 'fixed', top: pos.top, bottom: pos.bottom, left: pos.left, width: PANEL_WIDTH, maxWidth: 'calc(100vw - 16px)', maxHeight: pos.maxHeight, overflowY: 'auto',
            zIndex: 1000, background: 'var(--surface, #181c24)', border: '1px solid var(--border)', borderRadius: 10,
            boxShadow: '0 12px 32px rgba(0,0,0,0.45)', padding: 12, fontSize: 12, textAlign: 'left', fontWeight: 400,
          }}
        >
          <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 2, wordBreak: 'break-word' }}>{label}</div>
          <div style={{ ...muted, marginBottom: 8 }}>
            {ad ? 'Ad' : 'Ad set'} · {row.state || '—'} · bot says{' '}
            <strong style={{ color: ACTION_COLOR[row.action] || 'inherit' }}>{row.action || '—'}</strong>
            {windows.d5?.spend != null && <div>5D CPL {money(windows.d5.cpl)} · {money(windows.d5.spend)} spent · {windows.d5.hyrosLeads} Hyros</div>}
            <div>3D {money(windows.d3?.spend)} · {windows.d3?.hyrosLeads ?? '—'} Hyros · CPL {money(windows.d3?.cpl)}</div>
          </div>
          <form onSubmit={submit}>
            <label htmlFor={`fb-${adsetId}-${adId || 'set'}`} style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>Feedback</label>
            <textarea
              id={`fb-${adsetId}-${adId || 'set'}`}
              value={text}
              onChange={event => setText(event.target.value)}
              placeholder="Why is this ad good or bad? What should the bot learn from it?"
              rows={4}
              maxLength={FEEDBACK_MAX + 200}
              style={{
                width: '100%', boxSizing: 'border-box', resize: 'vertical', background: 'var(--bg, #0f1115)', color: 'var(--text)',
                border: '1px solid var(--border)', borderRadius: 6, padding: 8, fontSize: 12, fontFamily: 'inherit',
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', margin: '2px 0 8px', color: text.trim().length > FEEDBACK_MAX ? '#fb9292' : 'var(--text-muted)' }}>
              <span>{text.trim().length > FEEDBACK_MAX ? problem : ''}</span>
              <span>{text.trim().length} / {FEEDBACK_MAX}</span>
            </div>
            <div role="group" aria-label="Quick tag (optional)" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
              {TAGS.map(item => (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={tag === item.key}
                  onClick={() => setTag(current => (current === item.key ? null : item.key))}
                  style={{
                    border: `1px solid ${tag === item.key ? '#82d9a2' : 'var(--border)'}`, borderRadius: 14, padding: '3px 10px',
                    background: tag === item.key ? 'rgba(130, 217, 162, 0.15)' : 'transparent', color: 'var(--text)', cursor: 'pointer', fontSize: 12,
                  }}
                >{item.label}</button>
              ))}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <button
                type="submit"
                disabled={Boolean(problem) || busy}
                style={{
                  background: problem || busy ? 'var(--border)' : '#82d9a2', color: problem || busy ? 'var(--text-muted)' : '#0f1115',
                  border: 'none', borderRadius: 6, padding: '6px 14px', fontWeight: 700, cursor: problem || busy ? 'default' : 'pointer',
                }}
              >{busy ? 'Saving…' : 'Submit'}</button>
              {chosen && <span style={muted}>Tag: {chosen}</span>}
            </div>
          </form>
          {result && (
            <div role={result.ok ? 'status' : 'alert'} style={{ marginTop: 8, color: result.ok ? '#82d9a2' : '#fb9292' }}>{result.message}</div>
          )}
          <div style={{ borderTop: '1px solid var(--border)', marginTop: 12, paddingTop: 8 }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>Past notes{notes && notes.length > 0 ? ` (${notes.length})` : ''}</div>
            {notes === null && <div style={muted}>Loading…</div>}
            {notesError && <div style={{ color: '#fb9292' }}>{notesError}</div>}
            {notes && notes.length === 0 && !notesError && <div style={muted}>No notes yet for this {ad ? 'ad' : 'ad set'}.</div>}
            {(notes || []).map(note => (
              <div key={note.id} style={{ padding: '6px 0', borderTop: '1px solid var(--border)' }}>
                <div style={muted}>
                  {formatWhen(note.createdAt)}
                  {note.tag ? ` · ${tagLabel(note.tag) || note.tag}` : ''}
                  {note.botAction ? ` · bot said ${note.botAction}` : ''}
                  {!ad && note.adName ? ` · ad: ${note.adName}` : ''}
                </div>
                <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{note.text}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
