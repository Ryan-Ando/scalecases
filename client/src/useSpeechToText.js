import { useCallback, useEffect, useRef, useState } from 'react';

// Browser speech-to-text (Web Speech API) for dictating text into an input.
// Chrome / Edge expose webkitSpeechRecognition, Safari exposes SpeechRecognition (and webkitSpeechRecognition).

export const DICTATION_UNSUPPORTED_TOOLTIP = 'Voice dictation requires Chrome, Edge, or Safari';

// In browsers window === globalThis; looking at window first also works when tests supply a fake window.
export function defaultSpeechScope() {
  return typeof window !== 'undefined' ? window : globalThis;
}

export function getSpeechRecognitionCtor(scope = defaultSpeechScope()) {
  if (!scope) return null;
  const ctor = scope.SpeechRecognition || scope.webkitSpeechRecognition;
  return typeof ctor === 'function' ? ctor : null;
}

export function isSpeechRecognitionSupported(scope = defaultSpeechScope()) {
  return Boolean(getSpeechRecognitionCtor(scope));
}

// Joins dictated text onto what is already in the field, adding one space when needed.
export function appendDictation(base, addition) {
  const left = String(base ?? '');
  const right = String(addition ?? '').replace(/\s+/g, ' ').trim();
  if (!right) return left;
  if (!left) return right;
  return /\s$/.test(left) ? left + right : `${left} ${right}`;
}

// Splits one recognition result event into newly finalized text and the current interim text.
export function readRecognitionEvent(event) {
  const results = event?.results;
  let finalText = '';
  let interimText = '';
  if (!results) return { finalText, interimText };
  const start = Number.isInteger(event.resultIndex) ? event.resultIndex : 0;
  for (let i = start; i < results.length; i += 1) {
    const result = results[i];
    const transcript = result?.[0]?.transcript ?? '';
    if (result?.isFinal) finalText += transcript;
    else interimText += transcript;
  }
  return { finalText, interimText: interimText.trim() };
}

export function dictationErrorMessage(code) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'Microphone access was blocked. Allow the microphone for this site and try again.';
    case 'audio-capture':
      return 'No microphone was found.';
    case 'network':
      return 'Voice dictation failed because of a network error.';
    case 'language-not-supported':
      return 'Voice dictation does not support this language.';
    default:
      return `Voice dictation stopped (${code || 'unknown error'}).`;
  }
}

// Only one recognition runs at a time across the page: starting one stops whichever was listening.
let activeStop = null;

export function stopActiveDictation() {
  const stop = activeStop;
  if (stop) stop();
}

// Non-React controller so start/stop/result handling can be tested with a mocked SpeechRecognition.
// handlers: onFinal(text), onInterim(text), onListeningChange(bool), onError(message)
export function createDictation({ scope = globalThis, lang = 'en-US', handlers = {} } = {}) {
  let recognition = null;
  let wanted = false; // true between start() and an explicit stop()
  let restarts = 0;

  const emit = (name, ...args) => { if (typeof handlers[name] === 'function') handlers[name](...args); };

  function release(rec) {
    if (!rec) return;
    rec.onresult = null; rec.onerror = null; rec.onend = null; rec.onstart = null;
  }

  function begin() {
    const Ctor = getSpeechRecognitionCtor(scope);
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = lang;
    rec.onresult = event => {
      restarts = 0;
      const { finalText, interimText } = readRecognitionEvent(event);
      if (finalText.trim()) emit('onFinal', finalText);
      emit('onInterim', interimText);
    };
    rec.onerror = event => {
      const code = event?.error;
      // Silence or a manual abort are not failures; onend decides whether to keep listening.
      if (code === 'no-speech' || (code === 'aborted' && !wanted)) return;
      if (code === 'aborted') return;
      wanted = false;
      emit('onError', dictationErrorMessage(code));
    };
    rec.onend = () => {
      if (recognition !== rec) return;
      // Chrome ends continuous sessions after a pause; restart while the user still wants to dictate.
      if (wanted && restarts < 20) {
        restarts += 1;
        try { rec.start(); return; } catch { /* fall through and stop */ }
      }
      recognition = null;
      wanted = false;
      release(rec);
      if (activeStop === stop) activeStop = null;
      emit('onInterim', '');
      emit('onListeningChange', false);
    };
    recognition = rec;
    try {
      rec.start();
    } catch (err) {
      wanted = false;
      recognition = null;
      release(rec);
      if (activeStop === stop) activeStop = null;
      emit('onError', dictationErrorMessage(err?.name === 'NotAllowedError' ? 'not-allowed' : 'start-failed'));
      emit('onListeningChange', false);
      return false;
    }
    return true;
  }

  function start() {
    if (wanted) return true;
    if (!getSpeechRecognitionCtor(scope)) {
      emit('onError', DICTATION_UNSUPPORTED_TOOLTIP);
      return false;
    }
    if (activeStop && activeStop !== stop) activeStop();
    restarts = 0;
    wanted = true;
    activeStop = stop;
    emit('onError', '');
    const ok = begin();
    if (ok) emit('onListeningChange', true);
    return ok;
  }

  function stop() {
    if (!recognition && !wanted) return;
    const rec = recognition;
    recognition = null;
    wanted = false;
    if (activeStop === stop) activeStop = null;
    if (rec) {
      // Ask for the last pending words as a final result, then release the mic.
      try { rec.stop(); } catch { /* ignore */ }
      try {
        // Only not-yet-final words: finalized ones were already delivered through onresult.
        const { interimText } = readRecognitionEvent({ results: rec.results, resultIndex: 0 });
        if (interimText && interimText.trim()) emit('onFinal', interimText);
      } catch { /* results unavailable */ }
      release(rec);
      try { rec.abort(); } catch { /* ignore */ }
    }
    emit('onInterim', '');
    emit('onListeningChange', false);
  }

  return { start, stop, isListening: () => wanted, getRecognition: () => recognition };
}

// React hook. getValue() returns the field's current committed text; onChange(next) writes it back.
// The controller lives in a ref that is only touched inside effects and event handlers.
export function useSpeechToText({ getValue, onChange, lang = 'en-US', maxLength = Infinity, scope } = {}) {
  const [supported] = useState(() => isSpeechRecognitionSupported(scope || defaultSpeechScope()));
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');
  const latestRef = useRef({ getValue, onChange });
  const controllerRef = useRef(null);

  useEffect(() => { latestRef.current = { getValue, onChange }; });

  useEffect(() => {
    const controller = createDictation({
      scope: scope || defaultSpeechScope(),
      lang,
      handlers: {
        onFinal: text => {
          const get = latestRef.current.getValue;
          const current = typeof get === 'function' ? get() : '';
          let next = appendDictation(current, text);
          if (Number.isFinite(maxLength) && next.length > maxLength) next = next.slice(0, maxLength);
          if (typeof latestRef.current.onChange === 'function') latestRef.current.onChange(next);
        },
        onInterim: text => setInterim(text || ''),
        onListeningChange: value => setListening(value),
        onError: message => setError(message || ''),
      },
    });
    controllerRef.current = controller;
    // Unmount releases the mic.
    return () => { controller.stop(); controllerRef.current = null; };
  }, [lang, maxLength, scope]);

  const start = useCallback(() => { controllerRef.current?.start(); }, []);
  const stop = useCallback(() => { controllerRef.current?.stop(); }, []);
  const toggle = useCallback(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (controller.isListening()) controller.stop();
    else controller.start();
  }, []);

  const current = typeof getValue === 'function' ? getValue() : '';
  const preview = listening && interim ? appendDictation(current, interim) : current;

  return { supported, listening, interim, error, preview, start, stop, toggle, clearError: () => setError('') };
}
