// Voice dictation for the "Actual reason" input in the Hypotheses (unverified) footer.
// Pure helpers + the recognition controller run directly. The React components are bundled with esbuild
// (ships with Vite) and mounted with react-dom/client in a DOM with a mocked SpeechRecognition.
// DOM: linkedom if installed (e.g. via NODE_PATH); otherwise a small built-in DOM.
// No browser and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';
import {
  DICTATION_UNSUPPORTED_TOOLTIP, appendDictation, createDictation, dictationErrorMessage,
  getSpeechRecognitionCtor, isSpeechRecognitionSupported, readRecognitionEvent, stopActiveDictation,
} from './useSpeechToText.js';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- mock SpeechRecognition ----------
class MockRecognition {
  static instances = [];
  constructor() { this.started = 0; this.stopped = 0; this.aborted = 0; MockRecognition.instances.push(this); }
  start() { this.started += 1; }
  stop() { this.stopped += 1; }
  abort() { this.aborted += 1; }
  result(list) {
    const results = list.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal }));
    this.results = results;
    this.onresult?.({ results, resultIndex: 0 });
  }
  fail(error) { this.onerror?.({ error }); }
  end() { this.onend?.({}); }
}
const mockScope = () => ({ webkitSpeechRecognition: MockRecognition });

function collect() {
  const log = { finals: [], interim: [], listening: [], errors: [] };
  return {
    log,
    handlers: {
      onFinal: t => log.finals.push(t),
      onInterim: t => log.interim.push(t),
      onListeningChange: v => log.listening.push(v),
      onError: m => log.errors.push(m),
    },
  };
}

test('support detection: SpeechRecognition or webkitSpeechRecognition', () => {
  assert.equal(isSpeechRecognitionSupported({}), false);
  assert.equal(isSpeechRecognitionSupported(null), false);
  assert.equal(isSpeechRecognitionSupported({ webkitSpeechRecognition: MockRecognition }), true);
  assert.equal(getSpeechRecognitionCtor({ SpeechRecognition: MockRecognition }), MockRecognition);
  assert.equal(DICTATION_UNSUPPORTED_TOOLTIP, 'Voice dictation requires Chrome, Edge, or Safari');
});

test('appendDictation keeps existing text and adds one space when needed', () => {
  assert.equal(appendDictation('', 'hello'), 'hello');
  assert.equal(appendDictation('typed', 'spoken words'), 'typed spoken words');
  assert.equal(appendDictation('typed ', ' spoken'), 'typed spoken');
  assert.equal(appendDictation('typed', '   '), 'typed');
});

test('readRecognitionEvent separates final and interim text from resultIndex on', () => {
  const results = [Object.assign([{ transcript: 'old' }], { isFinal: true }), Object.assign([{ transcript: 'new words' }], { isFinal: true }), Object.assign([{ transcript: ' pend' }], { isFinal: false })];
  assert.deepEqual(readRecognitionEvent({ results, resultIndex: 1 }), { finalText: 'new words', interimText: 'pend' });
  assert.deepEqual(readRecognitionEvent({}), { finalText: '', interimText: '' });
});

test('error messages', () => {
  assert.match(dictationErrorMessage('not-allowed'), /Microphone access was blocked/);
  assert.match(dictationErrorMessage('service-not-allowed'), /Microphone access was blocked/);
  assert.match(dictationErrorMessage('audio-capture'), /No microphone/);
  assert.match(dictationErrorMessage('weird'), /weird/);
});

test('controller starts with continuous, interimResults and en-US, streams results, stops and releases the mic', () => {
  stopActiveDictation();
  MockRecognition.instances = [];
  const { log, handlers } = collect();
  const d = createDictation({ scope: mockScope(), handlers });
  assert.equal(d.start(), true);
  const rec = MockRecognition.instances[0];
  assert.equal(rec.continuous, true);
  assert.equal(rec.interimResults, true);
  assert.equal(rec.lang, 'en-US');
  assert.equal(rec.started, 1);
  assert.deepEqual(log.listening, [true]);
  rec.result([['moved budget', false]]);
  rec.result([['moved budget to TX', true]]);
  assert.deepEqual(log.interim, ['moved budget', '']);
  assert.deepEqual(log.finals, ['moved budget to TX']);
  d.stop();
  assert.equal(d.isListening(), false);
  assert.ok(rec.stopped >= 1 && rec.aborted >= 1, 'mic released');
  assert.equal(rec.onresult, null);
  assert.deepEqual(log.listening, [true, false]);
});

test('stopping keeps words that were still interim', () => {
  stopActiveDictation();
  MockRecognition.instances = [];
  const { log, handlers } = collect();
  const d = createDictation({ scope: mockScope(), handlers });
  d.start();
  MockRecognition.instances[0].result([['still talking', false]]);
  d.stop();
  assert.deepEqual(log.finals, ['still talking']);
});

test('only one dictation listens at a time', () => {
  stopActiveDictation();
  MockRecognition.instances = [];
  const a = collect(); const b = collect();
  const da = createDictation({ scope: mockScope(), handlers: a.handlers });
  const db = createDictation({ scope: mockScope(), handlers: b.handlers });
  da.start();
  db.start();
  assert.equal(da.isListening(), false);
  assert.equal(db.isListening(), true);
  assert.deepEqual(a.log.listening, [true, false]);
  db.stop();
});

test('permission denied reports an error and stops listening', () => {
  stopActiveDictation();
  MockRecognition.instances = [];
  const { log, handlers } = collect();
  const d = createDictation({ scope: mockScope(), handlers });
  d.start();
  const rec = MockRecognition.instances[0];
  rec.fail('not-allowed');
  rec.end();
  assert.match(log.errors.at(-1), /Microphone access was blocked/);
  assert.equal(d.isListening(), false);
  assert.equal(log.listening.at(-1), false);
  assert.equal(rec.started, 1, 'no restart after a permission error');
});

test('a pause restarts continuous recognition while still wanted; no-speech is not an error', () => {
  stopActiveDictation();
  MockRecognition.instances = [];
  const { log, handlers } = collect();
  const d = createDictation({ scope: mockScope(), handlers });
  d.start();
  const rec = MockRecognition.instances[0];
  rec.fail('no-speech');
  rec.end();
  assert.equal(rec.started, 2);
  assert.equal(d.isListening(), true);
  assert.deepEqual(log.errors, ['']);
  d.stop();
  rec.end();
  assert.equal(rec.started, 2);
});

test('unsupported browser: start fails with the tooltip message', () => {
  const { log, handlers } = collect();
  const d = createDictation({ scope: {}, handlers });
  assert.equal(d.start(), false);
  assert.deepEqual(log.errors, [DICTATION_UNSUPPORTED_TOOLTIP]);
});

// ---------- React components ----------
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mva-voice-')), 'bundle.cjs');
await build({
  stdin: {
    resolveDir: here,
    loader: 'jsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import MvaHypotheses, { DictateButton } from './MvaHypotheses.jsx';
      export const html = element => renderToStaticMarkup(element);
      export { React, createRoot, flushSync, MvaHypotheses, DictateButton };
    `,
  },
  bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
  define: { 'import.meta.env': '{}' },
  loader: { '.js': 'jsx' },
});
const mountedRoots = [];
const bundle = createRequire(import.meta.url)(out);
const { React, createRoot, flushSync, MvaHypotheses, DictateButton, html } = bundle;
const h = React.createElement;

// Small built-in DOM: enough for React DOM to mount, update and receive click events.
function makeMiniDom() {
  class Evt {
    constructor(type, init = {}) { this.type = type; this.bubbles = init.bubbles !== false; this.defaultPrevented = false; this.target = null; }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this.stopped = true; }
  }
  class Node {
    constructor() { this.childNodes = []; this.parentNode = null; this._listeners = {}; }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get nextSibling() { const p = this.parentNode; if (!p) return null; return p.childNodes[p.childNodes.indexOf(this) + 1] || null; }
    get previousSibling() { const p = this.parentNode; if (!p) return null; const i = p.childNodes.indexOf(this); return i > 0 ? p.childNodes[i - 1] : null; }
    appendChild(c) { return this.insertBefore(c, null); }
    insertBefore(c, ref) {
      if (c.nodeType === 11) { for (const k of [...c.childNodes]) this.insertBefore(k, ref); return c; }
      if (c.parentNode) c.parentNode.removeChild(c);
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      if (i < 0) this.childNodes.push(c); else this.childNodes.splice(i, 0, c);
      c.parentNode = this; return c;
    }
    removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c; }
    contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
    addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); }
    removeEventListener(t, fn) { this._listeners[t] = (this._listeners[t] || []).filter(f => f !== fn); }
    dispatchEvent(e) {
      if (!e.target) e.target = this;
      for (const fn of [...(this._listeners[e.type] || [])]) fn.call(this, e);
      if (e.bubbles && this.parentNode && !e.stopped) this.parentNode.dispatchEvent(e);
      return !e.defaultPrevented;
    }
    get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map(c => c.textContent).join(''); }
    set textContent(v) { if (this.nodeType === 3) { this.nodeValue = v; return; } this.childNodes.forEach(c => { c.parentNode = null; }); this.childNodes = []; if (v) this.appendChild(doc.createTextNode(String(v))); }
  }
  class Text extends Node { constructor(v) { super(); this.nodeType = 3; this.nodeName = '#text'; this.nodeValue = String(v); } }
  class Element extends Node {
    constructor(tag, ns) {
      super(); this.nodeType = 1; this.tagName = String(tag).toUpperCase(); this.nodeName = this.tagName; this.namespaceURI = ns || 'http://www.w3.org/1999/xhtml';
      this.attributes = {}; this.style = { setProperty() {}, removeProperty() {} }; this._value = undefined;
    }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    removeAttribute(k) { delete this.attributes[k]; }
    getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
    hasAttribute(k) { return k in this.attributes; }
    get className() { return this.attributes.class || ''; }
    focus() { doc.activeElement = this; }
    blur() { if (doc.activeElement === this) doc.activeElement = null; }
    matches(sel) {
      return sel.split(',').map(s => s.trim()).some(s => {
        const attr = s.match(new RegExp('\\[([\\w-]+)(?:="([^"]*)")?\\]'));
        if (attr) return attr[2] === undefined ? this.hasAttribute(attr[1]) : this.getAttribute(attr[1]) === attr[2];
        if (s.startsWith('.')) return this.className.split(' ').includes(s.slice(1));
        return s.toUpperCase() === this.tagName;
      });
    }
    querySelectorAll(sel) { const r = []; const walk = n => { for (const c of n.childNodes) { if (c.nodeType === 1) { if (c.matches(sel)) r.push(c); walk(c); } } }; walk(this); return r; }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    get ownerDocument() { return doc; }
  }
  for (const prop of ['value', 'disabled']) {
    Object.defineProperty(Element.prototype, prop, {
      configurable: true,
      get() { if (prop === 'value') return this._value !== undefined ? this._value : (this.attributes.value ?? ''); return Boolean(this._disabled) || this.hasAttribute('disabled'); },
      set(v) { if (prop === 'value') this._value = v == null ? '' : String(v); else this._disabled = v; },
    });
  }
  const doc = new Node();
  doc.nodeType = 9; doc.activeElement = null;
  doc.createElement = tag => new Element(tag);
  doc.createElementNS = (ns, tag) => new Element(tag, ns);
  doc.createTextNode = v => new Text(v);
  doc.createComment = v => { const t = new Text(v); t.nodeType = 8; return t; };
  doc.createDocumentFragment = () => { const f = new Node(); f.nodeType = 11; return f; };
  doc.documentElement = doc.createElement('html');
  doc.body = doc.createElement('body');
  doc.documentElement.appendChild(doc.body);
  // React checks `document.activeElement instanceof HTMLIFrameElement`; nothing here is an iframe.
  class HTMLIFrameElement extends Element {}
  return { doc, Evt, Element, HTMLIFrameElement };
}

let DOM = null;
for (const name of ['linkedom']) {
  try { DOM = { kind: name, ...createRequire(import.meta.url)(name) }; break; } catch { /* try the next one */ }
}
if (!DOM) DOM = { kind: 'mini' };
const REAL_INPUT_EVENTS = DOM.kind === 'jsdom';

function installDom({ speech = 'webkit' } = {}) {
  let doc; let Evt; let win;
  if (DOM.kind === 'jsdom') {
    const dom = new DOM.JSDOM('<!doctype html><html><body></body></html>');
    doc = dom.window.document; win = dom.window; Evt = win.Event;
  } else if (DOM.kind === 'linkedom') {
    const parsed = DOM.parseHTML('<!doctype html><html><body></body></html>');
    doc = parsed.document; win = parsed.window; Evt = win.Event;
  } else {
    const mini = makeMiniDom(); doc = mini.doc; Evt = mini.Evt; win = { HTMLIFrameElement: mini.HTMLIFrameElement };
    doc.defaultView = win; win.Event = Evt;
  }
  MockRecognition.instances = [];
  delete win.SpeechRecognition; delete win.webkitSpeechRecognition;
  if (speech === 'webkit') win.webkitSpeechRecognition = MockRecognition;
  if (speech === 'standard') win.SpeechRecognition = MockRecognition;
  const saved = {};
  const set = (k, v) => { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };
  set('window', win); set('document', doc); set('navigator', win.navigator || { userAgent: 'node' });
  set('Event', Evt); set('HTMLElement', DOM.kind !== 'mini' ? win.HTMLElement : function () {});
  set('HTMLIFrameElement', DOM.kind !== 'mini' ? win.HTMLIFrameElement : function () {});
  set('Node', DOM.kind !== 'mini' ? win.Node : function () {});
  set('IS_REACT_ACT_ENVIRONMENT', true);
  const restore = async () => {
    try { flushSync(() => mountedRoots.forEach(r => r.unmount())); } catch { /* already unmounted */ }
    mountedRoots.length = 0;
    // Let React's scheduled work finish while the DOM globals still exist.
    await new Promise(r => setTimeout(r, 20));
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  };
  return { doc, win, Evt, restore };
}

const INITIAL = {
  open: [
    { id: 'h1', level: 'adset', adsetName: 'FL 0522-iles how to PR-1', category: 'turned off', guess: { text: 'CPL too high' }, changeText: 'turned off' },
    { id: 'h2', level: 'adset', adsetName: 'TX 0409-gptvid lowball 2/2', category: 'budget raised', guess: { text: 'scaling' }, changeText: 'budget raised' },
  ],
  resolved: [],
};

function mountHypotheses(apiCalls) {
  const api = {
    list: async () => INITIAL,
    approve: async id => { apiCalls.push(['approve', id]); return { entry: { ...INITIAL.open[0], resolution: { outcome: 'approved' } } }; },
    correct: async (id, reason) => { apiCalls.push(['correct', id, reason]); return { entry: { ...INITIAL.open.find(e => e.id === id), resolution: { outcome: 'corrected', reason } } }; },
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(h(MvaHypotheses, { api, initial: INITIAL })));
  mountedRoots.push(root);
  return { container, root };
}
const all = (c, sel) => [...c.querySelectorAll(sel)];
const buttons = (c, label) => all(c, 'button').filter(b => b.textContent.trim() === label);
const click = el => flushSync(() => el.dispatchEvent(new window.Event('click', { bubbles: true })));
const dictateButtons = c => all(c, '[data-testid="dictate-button"]');
const reasonInput = c => c.querySelector('input[aria-label="Actual reason"]');
function type(input, value) {
  // Use the prototype setter so React's value tracker sees the change, as with a real keystroke.
  if (REAL_INPUT_EVENTS) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, value);
    flushSync(() => input.dispatchEvent(new window.Event('input', { bubbles: true })));
  } else {
    // DOMs without full input-event support: call the input's React onChange with the typed value.
    const propsKey = Object.keys(input).find(k => k.startsWith('__reactProps'));
    flushSync(() => input[propsKey].onChange({ target: { value } }));
  }
}
const tick = () => new Promise(r => setTimeout(r, 0));

test('DictateButton markup: idle, listening and unsupported states', async () => {
  const idle = html(h(DictateButton, { supported: true, listening: false }));
  assert.match(idle, /Dictate/);
  assert.doesNotMatch(idle, /disabled/);
  const listening = html(h(DictateButton, { supported: true, listening: true }));
  assert.match(listening, /Listening… Stop/);
  assert.match(listening, /dictate-indicator/);
  assert.match(listening, /aria-pressed="true"/);
  const unsupported = html(h(DictateButton, { supported: false, listening: false }));
  assert.match(unsupported, /disabled/);
  assert.match(unsupported, /title="Voice dictation requires Chrome, Edge, or Safari"/);
});

test('the mic button sits beside the Actual reason input only in the open Correct form', async () => {
  const env = installDom();
  try {
    const { container } = mountHypotheses([]);
    assert.equal(dictateButtons(container).length, 0, 'no mic before Correct');
    assert.equal(buttons(container, 'Approve').length, 2);
    click(buttons(container, 'Correct')[0]);
    const input = reasonInput(container);
    assert.ok(input);
    const mic = dictateButtons(container)[0];
    assert.ok(mic);
    assert.ok(input.parentNode === mic.parentNode, 'same form row');
    assert.ok(mic.previousSibling === input, 'mic directly beside the input');
    assert.match(mic.textContent, /Dictate/);
    assert.equal(dictateButtons(container).length, 1);
    assert.equal(buttons(container, 'Save').length, 1);
    assert.equal(buttons(container, 'Cancel').length, 1);
  } finally { await env.restore(); }
});

test('unsupported browser: mic button is disabled with the tooltip', async () => {
  const env = installDom({ speech: null });
  try {
    const { container } = mountHypotheses([]);
    click(buttons(container, 'Correct')[0]);
    const mic = dictateButtons(container)[0];
    assert.equal(mic.disabled, true);
    assert.equal(mic.getAttribute('title'), 'Voice dictation requires Chrome, Edge, or Safari');
    click(mic);
    assert.equal(MockRecognition.instances.length, 0);
  } finally { await env.restore(); }
});

test('dictation appends final text to typed text, shows interim live, and Stop ends it', async () => {
  const env = installDom({ speech: 'standard' });
  try {
    const { container } = mountHypotheses([]);
    click(buttons(container, 'Correct')[0]);
    type(reasonInput(container), 'Killed by mistake');
    assert.equal(reasonInput(container).value, 'Killed by mistake', 'typed text is in the field');
    const prefix = 'Killed by mistake ';
    click(dictateButtons(container)[0]);
    const rec = MockRecognition.instances[0];
    assert.ok(rec, 'recognition created');
    assert.equal(rec.continuous, true); assert.equal(rec.interimResults, true); assert.equal(rec.lang, 'en-US');
    assert.match(dictateButtons(container)[0].textContent, /Listening… Stop/);
    assert.ok(container.querySelector('[data-testid="dictate-indicator"]'));
    flushSync(() => { rec.result([['because the five day', false]]); });
    assert.equal(reasonInput(container).value, `${prefix}because the five day`, 'interim shown in the field');
    assert.match(container.querySelector('[data-testid="dictate-status"]').textContent, /because the five day/);
    flushSync(() => { rec.result([['because the 5 day CPL was fine', true]]); });
    assert.equal(reasonInput(container).value, `${prefix}because the 5 day CPL was fine`);
    flushSync(() => { rec.result([['and leads came in', true]]); });
    assert.equal(reasonInput(container).value, `${prefix}because the 5 day CPL was fine and leads came in`);
    click(dictateButtons(container)[0]);
    assert.match(dictateButtons(container)[0].textContent, /Dictate/);
    assert.ok(rec.aborted >= 1, 'mic released');
    assert.equal(container.querySelector('[data-testid="dictate-status"]'), null);
    assert.equal(reasonInput(container).value, `${prefix}because the 5 day CPL was fine and leads came in`, 'text kept after stop');
  } finally { await env.restore(); }
});

test('Save submits the dictated reason (same payload as typing) and stops dictation', async () => {
  const env = installDom();
  try {
    const calls = [];
    const { container } = mountHypotheses(calls);
    click(buttons(container, 'Correct')[1]);
    click(dictateButtons(container)[0]);
    const rec = MockRecognition.instances[0];
    flushSync(() => { rec.result([['relaunched as a copy', true]]); });
    assert.equal(reasonInput(container).value, 'relaunched as a copy');
    click(buttons(container, 'Save')[0]);
    await tick(); await tick();
    assert.ok(rec.aborted >= 1, 'Save stops dictation');
    assert.deepEqual(calls, [['correct', 'h2', 'relaunched as a copy']]);
    assert.equal(reasonInput(container), null, 'form closed after save');
  } finally { await env.restore(); }
});

test('Cancel stops dictation and closes the form', async () => {
  const env = installDom();
  try {
    const { container } = mountHypotheses([]);
    click(buttons(container, 'Correct')[0]);
    click(dictateButtons(container)[0]);
    const rec = MockRecognition.instances[0];
    click(buttons(container, 'Cancel')[0]);
    assert.ok(rec.aborted >= 1);
    assert.equal(reasonInput(container), null);
  } finally { await env.restore(); }
});

test('opening Correct on another row stops the previous dictation (one listener at a time)', async () => {
  const env = installDom();
  try {
    const { container } = mountHypotheses([]);
    click(buttons(container, 'Correct')[0]);
    click(dictateButtons(container)[0]);
    const first = MockRecognition.instances[0];
    // Cancel, then Correct on the other row.
    click(buttons(container, 'Cancel')[0]);
    click(buttons(container, 'Correct')[1]);
    click(dictateButtons(container)[0]);
    assert.ok(first.aborted >= 1);
    assert.equal(MockRecognition.instances.length, 2);
    assert.match(dictateButtons(container)[0].textContent, /Listening… Stop/);
  } finally { await env.restore(); }
});

test('unmounting while listening releases the mic', async () => {
  const env = installDom();
  try {
    const { container, root } = mountHypotheses([]);
    click(buttons(container, 'Correct')[0]);
    click(dictateButtons(container)[0]);
    const rec = MockRecognition.instances[0];
    flushSync(() => root.unmount());
    assert.ok(rec.aborted >= 1);
  } finally { await env.restore(); }
});

test('mic permission denied shows an inline error and typed text is kept', async () => {
  const env = installDom();
  try {
    const { container } = mountHypotheses([]);
    click(buttons(container, 'Correct')[0]);
    type(reasonInput(container), 'typed reason');
    click(dictateButtons(container)[0]);
    const rec = MockRecognition.instances[0];
    flushSync(() => { rec.fail('not-allowed'); rec.end(); });
    const err = container.querySelector('[data-testid="dictate-error"]');
    assert.ok(err);
    assert.match(err.textContent, /Microphone access was blocked/);
    assert.equal(reasonInput(container).value, 'typed reason');
    assert.match(dictateButtons(container)[0].textContent, /Dictate/);
  } finally { await env.restore(); }
});

test('Approve still works unchanged and never starts dictation', async () => {
  const env = installDom();
  try {
    const calls = [];
    const { container } = mountHypotheses(calls);
    click(buttons(container, 'Approve')[0]);
    await tick(); await tick();
    assert.deepEqual(calls, [['approve', 'h1']]);
    assert.equal(MockRecognition.instances.length, 0);
  } finally { await env.restore(); }
});
