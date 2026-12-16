import './language-controller.js';

/** 菜单、侧栏、标签栏和欢迎页的新建会话入口都用 data-session-action 声明。 */
export function createSessionMenu(actions) {
  const chooser = document.getElementById('new-session-modal');
  document.addEventListener('click', event => {
    const button = event.target.closest('[data-session-action]');
    if (!button) return;
    if (!chooser.hidden) chooser.hidden = true;
    const action = button.dataset.sessionAction;
    if (action === 'new') chooser.hidden = false;
    else void actions[action]();
  });
}
