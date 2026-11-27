// Alt + mouse wheel scrolls cue's chat from anywhere, even when the pointer is over
// another app. The OS only delivers the wheel to the window under the pointer, so this
// listens through a system-wide wheel hook (uiohook-napi) and reacts ONLY to wheel
// events with Alt held. Keyboard and click events are never subscribed to or read.

const VERTICAL = 3; // uiohook WheelDirection.VERTICAL
const PIXELS_PER_NOTCH = 100;
const MAX_NOTCHES_PER_EVENT = 8; // a fast flick must not teleport the chat

// -> signed pixels to scroll (positive = down), or null when the event is not an
// Alt+vertical-wheel gesture. Alt must be the only modifier so Ctrl+Alt / Shift+Alt
// combinations used by other apps are left alone.
function wheelToScrollPixels(event) {
  if (!event || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if (event.direction !== undefined && event.direction !== VERTICAL) return null;
  const rotation = Number(event.rotation);
  if (!Number.isFinite(rotation) || rotation === 0) return null;
  const notches = Math.max(-MAX_NOTCHES_PER_EVENT, Math.min(MAX_NOTCHES_PER_EVENT, rotation));
  return Math.round(notches * PIXELS_PER_NOTCH);
}

// Starts the hook. `loadHook` is injectable for tests; the real one requires the native
// module lazily so a missing or blocked binary degrades to "feature off", never a crash.
// Returns { active, stop }.
function startChatWheel({ onScroll, loadHook = () => require('uiohook-napi').uIOhook, log = () => {} } = {}) {
  let hook = null;
  try {
    hook = loadHook();
    hook.on('wheel', (event) => {
      const pixels = wheelToScrollPixels(event);
      if (pixels !== null) onScroll(pixels);
    });
    hook.start();
  } catch (error) {
    log(error);
    try { if (hook && typeof hook.stop === 'function') hook.stop(); } catch (_) { /* already stopped */ }
    return { active: false, stop() {} };
  }
  return {
    active: true,
    stop() {
      try { hook.stop(); } catch (_) { /* already stopped */ }
    }
  };
}

module.exports = { wheelToScrollPixels, startChatWheel, PIXELS_PER_NOTCH, MAX_NOTCHES_PER_EVENT };
