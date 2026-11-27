// Turns an Electron accelerator ('CommandOrControl+Shift+Return') into the key
// labels shown in the UI. Plain script so the renderer can load it and tests can require it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CueShortcutFormat = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const MAC = {
    commandorcontrol: '⌘', cmdorctrl: '⌘', command: '⌘', cmd: '⌘', super: '⌘', meta: '⌘',
    control: '⌃', ctrl: '⌃', alt: '⌥', option: '⌥', altgr: '⌥', shift: '⇧'
  };
  const OTHER = {
    commandorcontrol: 'Ctrl', cmdorctrl: 'Ctrl', command: 'Ctrl', cmd: 'Ctrl', super: 'Win', meta: 'Win',
    control: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt', option: 'Alt', altgr: 'AltGr', shift: 'Shift'
  };
  const KEYS = {
    return: '↵', enter: '↵', space: 'Space', escape: 'Esc', esc: 'Esc', tab: 'Tab',
    up: '↑', down: '↓', left: '←', right: '→', backspace: '⌫', delete: 'Del'
  };

  // -> ['Ctrl', 'Shift', '↵'] (or ['⌘', '⇧', '↵'] on macOS)
  function formatAccelerator(accelerator, isMac) {
    if (typeof accelerator !== 'string' || !accelerator.trim()) return [];
    const table = isMac ? MAC : OTHER;
    return accelerator.split('+').map((part) => part.trim()).filter(Boolean).map((part) => {
      const lower = part.toLowerCase();
      if (table[lower]) return table[lower];
      if (KEYS[lower]) return KEYS[lower];
      return part.length === 1 ? part.toUpperCase() : part;
    });
  }

  return { formatAccelerator };
});
