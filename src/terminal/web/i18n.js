import { messages } from './locales.js';

const storageKey = 'endlesst.language';
const reverse = new Map(Object.entries(messages).map(([en, zh]) => [zh, en]));
let language = /^zh\b/i.test(globalThis.navigator?.language || 'zh') ? 'zh' : 'en';
try { const saved = localStorage.getItem(storageKey); if (saved === 'zh' || saved === 'en') language = saved; } catch {}
const listeners = new Set();
const liveText = new Map();
let textWrites = 0;
export const getLanguage = () => language;
export function setText(element, render) {
  if (++textWrites % 64 === 0) for (const node of liveText.keys()) if (!node.isConnected) liveText.delete(node);
  liveText.set(element, render);
  element.textContent = t(render() ?? '');
}
export function t(source, values = {}) {
  const key = reverse.get(source) || source;
  const text = language === 'zh' ? messages[key] || source : key;
  return text.replace(/\{(\w+)\}/g, (match, key) => Object.hasOwn(values, key) ? String(values[key]) : match);
}
export function onLanguageChange(listener) { listeners.add(listener); return () => listeners.delete(listener); }
export function setLanguage(value) {
  if (value !== 'zh' && value !== 'en') return;
  language = value;
  try { localStorage.setItem(storageKey, value); } catch {}
  if (typeof document !== 'undefined') translateStatic();
  for (const [element, render] of liveText) {
    if (!element.isConnected) { liveText.delete(element); continue; }
    element.textContent = t(render() ?? '');
  }
  for (const listener of listeners) listener();
}

// 只绑定页面原有的静态文本，不观察或翻译终端输出、用户输入、设备名称和后续 DOM。
const bindings = [];
function bindStatic() {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode, source = node.textContent.trim();
    if (node.parentElement.closest('script, style, textarea, pre, code, .xterm, [data-no-i18n]')) continue;
    if (messages[source] || reverse.has(source)) bindings.push({ node, source, last: node.textContent, prefix: node.textContent.match(/^\s*/)[0], suffix: node.textContent.match(/\s*$/)[0] });
  }
  for (const node of document.querySelectorAll('[title], [aria-label], [placeholder], [alt]')) {
    for (const attr of ['title', 'aria-label', 'placeholder', 'alt']) {
      const source = node.getAttribute(attr);
      if (messages[source] || reverse.has(source)) bindings.push({ node, attr, source, last: source, prefix: '', suffix: '' });
    }
  }
}
function translateStatic() {
  document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
  for (const binding of bindings) {
    const { node, attr, source, prefix, suffix } = binding;
    if (!node.isConnected || (attr ? node.getAttribute(attr) : node.textContent) !== binding.last) continue;
    binding.last = prefix + t(source) + suffix;
    if (attr) node.setAttribute(attr, binding.last); else node.textContent = binding.last;
  }
}
if (typeof document !== 'undefined') { bindStatic(); translateStatic(); }
globalThis.addEventListener?.('storage', event => { if (event.key === storageKey && event.newValue !== language) setLanguage(event.newValue); });
