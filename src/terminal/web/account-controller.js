import { t, setText } from './i18n.js';
/** 菜单栏打开账号窗口；注册在云端网页完成，登录后 gateway 自动绑定当前设备。 */
export function createAccountController({ rpc, root = document }) {
  const $ = id => root.getElementById(id);
  const menuButton = $('platform-account'), modal = $('account-modal');
  let busy = '', account, agentValue, generation = 0;
  function close() {
    modal.hidden = true;
    $('account-password').value = '';
  }
  menuButton.addEventListener('click', () => {
    modal.hidden = false;
    (account?.authenticated ? modal.querySelector('.modal-close') : $('account-username')).focus();
  });
  for (const button of modal.querySelectorAll('[data-account-close]')) button.addEventListener('click', close);
  const messages = {
    DEVICE_ALREADY_CLAIMED: '已登录，本机属于其他账号。请由原账号解除绑定后重试。',
    PAIRING_FAILED: '已登录，当前设备暂未连接，请检查网络后重试。',
    LOGIN_DENIED: '账号或密码不正确，请重试。', AUTH_FAILED: '登录已失效，请重新登录。',
    RATE_LIMITED: '尝试过于频繁，请稍后再登录。',
    IDENTITY_UNAVAILABLE: '账号服务暂时不可用，请稍后重试。本机操作可以继续。',
    MEMBERSHIP_UNAVAILABLE: '账号服务暂时不可用，请稍后重试。本机操作可以继续。',
  };
  function controls() {
    const guestOnline = agentValue?.status?.connected && agentValue.status.pairingStatus === 'guest';
    modal.setAttribute('aria-busy', String(Boolean(busy)));
    for (const id of ['account-login', 'account-retry', 'account-logout', 'account-username', 'account-password']) $(id).disabled = Boolean(busy);
    $('account-guest').disabled = Boolean(busy) || !agentValue || guestOnline;
    setText($('account-login'), () => busy === 'login' ? t('正在登录…') : t('登录'));
    setText($('account-retry'), () => busy === 'bind' ? t('正在添加…') : t('重试添加当前设备'));
    setText($('account-logout'), () => busy === 'logout' ? t('正在退出…') : t('退出登录'));
    setText($('account-guest'), () => busy === 'guest' ? t('正在连接…') : guestOnline ? t('免费直连已开启') : t('暂不登录，启用免费直连'));
  }
  function render(value) {
    agentValue = value;
    const url = new URL(value.agent.cloudUrl);
    if (url.username || url.password || !(url.protocol === 'wss:' || url.protocol === 'ws:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error(t('账号服务地址无效。'));
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'; url.pathname = '/account/'; url.search = ''; url.hash = '';
    $('account-center').href = url.href;
    const signup = new URL(url); signup.search = '?register=1'; $('account-register').href = signup.href;
    const authenticated = account?.authenticated === true;
    $('account-login-form').hidden = authenticated; $('account-logout').hidden = !authenticated;
    $('account-register').hidden = authenticated;
    $('account-center').hidden = !authenticated;
    $('account-identity').hidden = !authenticated && !value.agent.enabled;
    $('account-device-name').textContent = account?.currentDevice?.name || value.agent.name || t('当前设备');
    $('account-member-name').hidden = !authenticated;
    $('account-member-name').textContent = account?.member?.displayName ?? '';
    $('account-retry').hidden = !authenticated || account.currentDevice?.bound;
    const bound = account?.currentDevice?.bound;
    $('account-status').dataset.kind = authenticated && !bound ? 'notice' : 'normal';
    setText($('account-status'), () => authenticated ? bound
      ? t("Signed in. This device is in My devices. Status: {0}.", { 0: value.status?.connected ? t('在线') : t('正在连接') })
      : messages[account.bindingError] || t('已登录，本机尚未加入账号，可重试添加。')
      : value.status?.pairingStatus === 'guest' ? t("Direct access: {0}. Sign in and bind this device to enable relay with a monthly allowance.", { 0: value.status?.connected ? t('已在线') : t('正在连接') })
      : t('登录后，当前设备会自动加入你的账号。'));
    setText($('account-hint'), () => authenticated
      ? t('在账号中心查看设备和免费额度。退出登录不会移除账号中的设备。')
      : t('本机操作无需登录。注册在网页完成，之后回到这里登录即可。'));
    $('account-guest').hidden = authenticated || (value.agent.paired && value.status?.connected);
    const relay = account?.usage, guestRelay = value.status?.pairingStatus === 'paired' ? value.status?.relayUsage : undefined;
    $('account-relay-usage').hidden = !relay && !guestRelay;
    if (relay || guestRelay) {
      const used = relay?.relayUsedBytes ?? guestRelay.usedBytes;
      const limit = relay ? relay.relayLimitBytes : guestRelay.limitBytes;
      setText($('account-relay-usage'), () => t("Relay this month: {0} / {1}. Direct connections do not count.", { 0: (used / 1048576).toFixed(1), 1: limit === null ? t('不限额') : (limit / 1048576).toFixed(0) + ' MiB' }));
    }
    controls();
  }
  function showError(error) {
    $('account-status').dataset.kind = 'error';
    setText($('account-status'), () => messages[error.message] || t('暂时无法完成操作，请检查网络后重试。本机操作可以继续。'));
  }
  async function refresh() {
    if (busy) return;
    const current = generation;
    try {
      const status = await rpc.call('account.status'), config = await rpc.call('config.agent.get');
      if (busy || current !== generation) return;
      account = status; render(config);
    }
    catch (error) {
      if (busy || current !== generation) return;
      if (error.message === 'AUTH_FAILED') { account = undefined; if (agentValue) render(agentValue); }
      showError(error);
    }
  }
  async function action(kind, task) {
    if (busy) return;
    busy = kind; generation++; controls();
    $('account-status').dataset.kind = 'normal';
    try { await task(); render(await rpc.call('config.agent.get')); }
    catch (error) { showError(error); }
    finally { busy = ''; controls(); }
  }
  $('account-login-form').addEventListener('submit', event => {
    event.preventDefault();
    const username = $('account-username').value.trim(), password = $('account-password').value;
    $('account-password').value = '';
    void action('login', async () => { setText($('account-status'), () => t('正在登录并连接当前设备…')); account = await rpc.call('account.login', { username, password }); });
  });
  $('account-logout').addEventListener('click', () => { void action('logout', async () => { account = await rpc.call('account.logout'); }); });
  $('account-retry').addEventListener('click', () => { void action('bind', async () => { account = await rpc.call('account.bind'); }); });
  $('account-guest').addEventListener('click', () => { void action('guest', async () => {
    setText($('account-status'), () => t('正在启用免费远程连接…'));
    const current = await rpc.call('config.agent.get');
    await rpc.call('config.agent.set', { enabled: true, guestEnabled: true, cloudUrl: current.agent.cloudUrl, name: current.agent.name });
    const until = Date.now() + 20_000;
    while (Date.now() < until) { const value = await rpc.call('config.agent.get'); if (value.status?.connected) return; await new Promise(resolve => setTimeout(resolve, 100)); }
    throw new Error(t('免费连接暂未上线，请检查网络后重试。'));
  }); });
  $('account-pair').addEventListener('click', () => { close(); $('platform-agent-pairing').click(); });
  const timer = root.defaultView?.setInterval(() => { if (!root.hidden) void refresh(); }, 20_000);
  root.defaultView?.addEventListener('pagehide', () => root.defaultView.clearInterval(timer), { once: true });
  root.defaultView?.addEventListener('focus', () => { void refresh(); });
  return { refresh };
}
