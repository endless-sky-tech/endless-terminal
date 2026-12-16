// 左下角统一菜单：分类导航、弹层定位与焦点只在这里管理。
const toggle = document.getElementById('app-menu-button');
const menu = document.getElementById('application-menu');
const entries = [...menu.querySelectorAll('.menu-root')].map(root => ({
  button: root.querySelector('.menu-item'), menu: root.querySelector('.app-menu'),
}));
const itemsOf = panel => [...panel.querySelectorAll(':scope > [role^="menuitem"], :scope > .menu-root > [role^="menuitem"]')]
  .filter(item => !item.hidden && !item.disabled);
const opened = () => entries.find(entry => !entry.menu.hidden);
let hoverOpened;

function closeSubmenu() {
  const entry = opened();
  if (!entry) return;
  entry.menu.hidden = true;
  entry.button.setAttribute('aria-expanded', 'false');
  hoverOpened = undefined;
}
function close() {
  closeSubmenu();
  menu.hidden = true;
  toggle.setAttribute('aria-expanded', 'false');
}
function position(panel, left, top) {
  const bounds = panel.getBoundingClientRect(), margin = 8;
  panel.style.left = `${Math.max(margin, Math.min(left, innerWidth - bounds.width - margin))}px`;
  panel.style.top = `${Math.max(margin, Math.min(top, innerHeight - bounds.height - margin))}px`;
}
function place() {
  const anchor = toggle.getBoundingClientRect();
  const height = menu.getBoundingClientRect().height;
  position(menu, anchor.left, anchor.top >= height + 14 ? anchor.top - height - 6 : anchor.bottom + 6);
  const entry = opened();
  if (!entry) return;
  const row = entry.button.getBoundingClientRect(), width = entry.menu.getBoundingClientRect().width;
  position(entry.menu, row.right + 4 + width <= innerWidth - 8 ? row.right + 4 : row.left - width - 4, row.top - 5);
}
function open(entry) {
  if (menu.hidden) {
    menu.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
  }
  if (entry && opened() !== entry) {
    closeSubmenu();
    entry.menu.hidden = false;
    entry.button.setAttribute('aria-expanded', 'true');
  }
  place();
}
function focusItem(panel, index) {
  const items = itemsOf(panel);
  if (items.length) items[(index + items.length) % items.length].focus();
}

toggle.addEventListener('click', () => { if (menu.hidden) open(); else close(); });
for (const entry of entries) {
  entry.button.addEventListener('click', () => {
    // 鼠标滑入后紧接着的点击仍保持当前分类展开。
    if (hoverOpened === entry) { hoverOpened = undefined; return; }
    if (opened() === entry) closeSubmenu(); else open(entry);
  });
  entry.button.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse' || menu.hidden || opened() === entry) return;
    open(entry); hoverOpened = entry;
  });
  entry.button.addEventListener('pointerleave', () => { if (hoverOpened === entry) hoverOpened = undefined; });
}
menu.addEventListener('click', event => {
  const item = event.target.closest('[role^="menuitem"]');
  if (item && !item.classList.contains('menu-item')) close();
});
document.addEventListener('pointerdown', event => {
  if (!menu.contains(event.target) && !toggle.contains(event.target)) close();
}, true);
window.addEventListener('resize', () => { if (!menu.hidden) place(); });
// 语言切换及桌面能力加载可能改变菜单尺寸，保持弹层在可视范围内。
const observer = new ResizeObserver(() => { if (!menu.hidden) place(); });
observer.observe(menu);
observer.observe(toggle);
for (const entry of entries) observer.observe(entry.menu);

document.addEventListener('keydown', event => {
  const inMenu = menu.contains(event.target), onToggle = toggle.contains(event.target);
  if (!inMenu && !onToggle) return;
  const entry = entries.find(entry => entry.menu.contains(event.target));
  const category = entries.find(entry => entry.button === event.target);
  const panel = entry?.menu || menu;
  if (event.key === 'Escape') {
    if (menu.hidden) return;
    event.preventDefault();
    if (entry || opened()) {
      const parent = opened(); closeSubmenu(); parent?.button.focus();
    } else { close(); toggle.focus(); }
  } else if (event.key === 'Tab') {
    if (!menu.hidden) { toggle.focus(); close(); }
  } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    open();
    const items = itemsOf(panel), index = items.indexOf(event.target);
    focusItem(panel, event.key === 'Home' ? 0 : event.key === 'End' || (onToggle && event.key === 'ArrowUp') ? -1
      : onToggle ? 0 : index + (event.key === 'ArrowDown' ? 1 : -1));
  } else if (event.key === 'ArrowRight' && category) {
    event.preventDefault(); open(category); focusItem(category.menu, 0);
  } else if (event.key === 'ArrowLeft' && entry) {
    event.preventDefault(); closeSubmenu(); entry.button.focus();
  } else if ((event.key === 'Enter' || event.key === ' ') && category) {
    event.preventDefault(); open(category); focusItem(category.menu, 0);
  }
});
