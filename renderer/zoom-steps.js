// UI zoom stepping for Ctrl/Cmd + / - / 0. Plain script so the renderer loads it and tests can require it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CueZoom = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MIN = 0.8;
  const MAX = 2.5;
  const STEP = 0.1;

  const clamp = (value) => Math.min(MAX, Math.max(MIN, Math.round(value * 100) / 100));

  // Returns the next zoom factor for a key, or null when the key is not a zoom key.
  function nextZoom(current, key) {
    const base = Number.isFinite(current) ? current : 1;
    if (key === '+' || key === '=') return clamp(base + STEP);
    if (key === '-' || key === '_') return clamp(base - STEP);
    if (key === '0') return 1;
    return null;
  }

  return { MIN, MAX, STEP, clamp, nextZoom };
});
