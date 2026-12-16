import { DeviceRpcClient } from './device-rpc.js';
import { getLanguage, setLanguage, onLanguageChange, t, setText } from './i18n.js';

// 语言是“设置”菜单里的单选项；其他窗口改了语言时这里同步勾选状态。
const options = [...document.querySelectorAll('[data-language]')];
const rpc = new DeviceRpcClient();
let generation = 0;
function render() { for (const option of options) option.setAttribute('aria-checked', String(option.dataset.language === getLanguage())); }
render(); onLanguageChange(render);
// 桌面端使用持久配置，避免随机监听端口使浏览器 origin 改变后丢失语言。
const desktop = rpc.call('system.capabilities').then(value => value.methods.includes('system.desktop.get')).catch(() => false);
void desktop.then(async available => {
  if (!available) return;
  const preferences = await rpc.call('system.desktop.get');
  if (generation === 0 && preferences.language) setLanguage(preferences.language);
}).catch(() => {});
let saving = Promise.resolve();
for (const option of options) option.addEventListener('click', () => {
  generation++;
  const { language } = option.dataset;
  setLanguage(language);
  saving = saving.then(async () => {
    if (!await desktop) return;
    const { keepRunning, openAtLogin } = await rpc.call('system.desktop.get');
    await rpc.call('system.desktop.set', { keepRunning, openAtLogin, language });
  }).catch(() => {
    const message = document.getElementById('connection-message');
    setText(message, () => t('Unable to save language. Try selecting it again.')); message.hidden = false;
  });
});
