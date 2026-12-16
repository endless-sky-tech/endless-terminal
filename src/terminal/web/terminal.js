const terminals = new Map();

// 背景与 style.css 的 --bg-canvas 一致，窗格留白处才不会出现色差。
const THEME = {
  background: '#141414',
  foreground: '#d7dce5',
  cursor: '#4d8dff',
  cursorAccent: '#141414',
  selectionBackground: '#2f6fe655',
  scrollbarSliderBackground: '#2a355099', scrollbarSliderHoverBackground: '#3a4868cc', scrollbarSliderActiveBackground: '#4d8dff99',
  black: '#1e293b',   red: '#ef4444',   green: '#10b981',  yellow: '#f59e0b',
  blue: '#3b82f6',    magenta: '#8b5cf6', cyan: '#06b6d4',  white: '#e2e8f0',
  brightBlack: '#334155', brightRed: '#f87171', brightGreen: '#34d399', brightYellow: '#fbbf24',
  brightBlue: '#60a5fa', brightMagenta: '#a78bfa', brightCyan: '#22d3ee', brightWhite: '#f8fafc',
};

export function createTerminal(port, container, { scrollback = 5000 } = {}) {
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 14,
    fontFamily: 'Consolas, "Cascadia Code", "Courier New", monospace',
    theme: THEME,
    scrollback,
  });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(container);
  fitAddon.fit();

  terminals.set(port, { term, fitAddon });
  return term;
}

export function removeTerminal(port) {
  const entry = terminals.get(port);
  if (entry) {
    entry.term.dispose();
    terminals.delete(port);
  }
}

export function getTerminal(port) {
  return terminals.get(port);
}

export function getTerminalSelection(port) {
  const entry = terminals.get(port);
  return entry?.term.getSelection ? entry.term.getSelection() : '';
}

export function getTerminalPorts() {
  return Array.from(terminals.keys());
}

export function fitAll() {
  for (const { term, fitAddon } of terminals.values()) {
    if (!term.element?.checkVisibility()) continue;
    try { fitAddon.fit(); } catch {}
  }
}

export function writeToTerminal(port, data, callback) {
  const entry = terminals.get(port);
  if (entry) entry.term.write(data, callback);
}

export function clearTerminal(port) {
  const entry = terminals.get(port);
  if (entry) entry.term.clear();
}

export async function writeClipboardText(text) {
  if (!text) return false;

  const clipboard = globalThis.navigator?.clipboard;
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {}
  }

  const input = document.createElement('textarea');
  input.value = text;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  input.style.top = '0';
  document.body.appendChild(input);
  input.select();
  const copied = document.execCommand('copy');
  input.remove();
  return copied;
}
