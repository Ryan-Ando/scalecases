import { useEffect, useRef, useState } from 'react';
import { WINDOWS, rowsOf, statusLine } from './mvaStateCpl.js';
import { formatPt } from './mvaFreshness.js';

const BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const CELL = { padding: '5px 8px', borderBottom: '1px solid var(--border)', whiteSpace: 'nowrap' };
const RIGHT = { ...CELL, textAlign: 'right' };
const MUTED = { color: 'var(--text-muted)', fontWeight: 400 };
const TONE = { muted: 'var(--text-muted)', warn: '#f59e0b', error: '#fb9292' };

function money(value) {
  if (value == null || Number.isNaN(Number(value))) return '—';
  return `$${Math.round(Number(value)).toLocaleString('en-US')}`;
}

function Cell({ cell, bold = false }) {
  return (
    <>
      <td style={{ ...RIGHT, fontWeight: 700 }}>{money(cell?.cpl)}</td>
      <td style={{ ...RIGHT, fontWeight: bold ? 700 : 400 }}>{cell ? cell.leads.toLocaleString('en-US') : '—'}</td>
      <td style={{ ...RIGHT, fontWeight: bold ? 700 : 400 }}>{money(cell?.spend)}</td>
    </>
  );
}

// Hyros spend / Hyros Last Click leads by state, today and the last 5 Pacific days.
// Reads /api/mva/hyros-state-cpl; the server refreshes the report when it is older than 10 min.
export default function MvaStateCpl() {
  const [doc, setDoc] = useState(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  const alive = useRef(true);

  async function load() {
    try {
      const response = await fetch(`${BASE}/api/mva/hyros-state-cpl`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`status ${response.status}`);
      const data = await response.json();
      if (alive.current) { setDoc(data); setNow(Date.now()); }
    } catch (error) {
      if (alive.current) setDoc(current => ({ ...(current || { ok: false }), lastError: error.message }));
    }
  }

  async function refresh() {
    if (busy) return;
    setBusy(true);
    try {
      await fetch(`${BASE}/api/mva/hyros-state-cpl/refresh`, { method: 'POST' });
    } catch { /* the poll below reports the outcome */ }
    setTimeout(() => { setBusy(false); load(); }, 4000);
  }

  // The keyed read-only link for the Claude app widget builder or Scriptable.
  async function copyLink() {
    try {
      const response = await fetch(`${BASE}/api/mva/widget-link`);
      const { text } = await response.json();
      await navigator.clipboard.writeText(text);
      setCopied('Widget link copied. Paste it into the Claude app when it asks where to get the data.');
    } catch (error) {
      setCopied('Could not copy the link: ' + error.message);
    }
    setTimeout(() => setCopied(''), 6000);
  }

  useEffect(() => {
    alive.current = true;
    load();
    const timer = setInterval(load, 60000);
    return () => { alive.current = false; clearInterval(timer); };
  }, []);

  // While a refresh runs on the server, poll faster so the numbers land as soon as it finishes.
  useEffect(() => {
    if (!doc?.running) return undefined;
    const timer = setInterval(load, 3000);
    return () => clearInterval(timer);
  }, [doc?.running]);

  const status = statusLine(doc, now, formatPt);
  const rows = rowsOf(doc);
  const windows = doc?.windows;
  const waiting = busy || Boolean(doc?.running);

  return (
    <section data-testid="hyros-state-cpl" style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 12, marginBottom: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 6 }}>
        <h2 style={{ fontSize: 15, margin: 0 }}>Hyros CPL by state</h2>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Hyros ad spend divided by Hyros Last Click leads. Same report as the decisions. No Meta.</span>
        <button type="button" onClick={copyLink} title="Read-only link with a key, for the Claude app's Home Screen widgets or the Scriptable widget"
          style={{ marginLeft: 'auto', padding: '4px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text)', fontSize: 12, cursor: 'pointer' }}>
          Copy widget link
        </button>
        <button type="button" onClick={refresh} disabled={waiting}
          style={{ padding: '4px 10px', borderRadius: 6, border: '1px solid #3b82f6', background: waiting ? 'transparent' : '#2563eb', color: waiting ? 'var(--text-muted)' : '#fff', fontSize: 12, fontWeight: 600, cursor: waiting ? 'not-allowed' : 'pointer' }}>
          {waiting ? 'Refreshing' : 'Refresh'}
        </button>
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              <th style={{ ...CELL, textAlign: 'left' }}>State</th>
              {WINDOWS.map(([label, key]) => ['CPL', 'Leads', 'Spend'].map(metric => (
                <th key={`${key}-${metric}`} style={RIGHT} title={windows?.[key] ? `${windows[key].start} to ${windows[key].end} (Pacific)` : undefined}>
                  {label} {metric}
                </th>
              )))}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.state}>
                <td style={{ ...CELL, fontWeight: 600 }}>{row.state}</td>
                {WINDOWS.map(([, key]) => <Cell key={key} cell={row[key]} />)}
              </tr>
            ))}
            {doc?.all && (
              <tr style={{ background: 'var(--surface)' }}>
                <td style={{ ...CELL, fontWeight: 700 }}>All states</td>
                {WINDOWS.map(([, key]) => <Cell key={key} cell={doc.all[key]} bold />)}
              </tr>
            )}
            {doc?.generatedAt && !rows.length && (
              <tr><td colSpan={1 + WINDOWS.length * 3} style={{ ...CELL, ...MUTED }}>No Facebook ad sets in the Hyros report for these windows.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <div role="status" style={{ fontSize: 11, marginTop: 6, color: TONE[status.tone] || TONE.muted }}>{copied || status.text}</div>
    </section>
  );
}
