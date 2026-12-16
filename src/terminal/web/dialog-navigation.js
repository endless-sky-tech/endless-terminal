// 所有设置窗口共用键盘导航；交互终端仍自行处理 Tab 和 Escape。
const modals = [...document.querySelectorAll('.modal')];
const visibleModal = () => modals.findLast(modal => !modal.hidden);
const controls = modal => [...modal.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]')]
  .filter(control => !control.disabled && control.tabIndex >= 0 && control.checkVisibility({ visibilityProperty: true }));

document.addEventListener('keydown', event => {
  const modal = visibleModal();
  if (!modal || event.target.closest('.xterm')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
    modal.querySelector('.modal-close')?.click();
  } else if (event.key === 'Tab') {
    const items = controls(modal), first = items[0], last = items.at(-1);
    if (first && (!modal.contains(document.activeElement) || (event.shiftKey ? document.activeElement === first : document.activeElement === last))) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }
}, true);

// 没有独立控制器的窗口用属性声明开关。
for (const trigger of document.querySelectorAll('[data-dialog-open]')) {
  trigger.addEventListener('click', () => { document.getElementById(trigger.dataset.dialogOpen).hidden = false; });
}
for (const trigger of document.querySelectorAll('[data-dialog-close]')) {
  trigger.addEventListener('click', () => { trigger.closest('.modal').hidden = true; });
}

for (const modal of modals) {
  new MutationObserver(() => {
    if (!modal.hidden) {
      if (!modal.contains(document.activeElement)) controls(modal)[0]?.focus();
    } else if (!visibleModal()) {
      document.getElementById(modal.dataset.returnFocus)?.focus();
    }
  }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
}
