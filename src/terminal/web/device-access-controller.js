import { t, setText, onLanguageChange } from './i18n.js';

/** 本机签发邀请，按服务端返回的实际权限管理客户端。 */
export function createDeviceAccessController({ rpc, root = document }) {
  const $ = id => root.getElementById(id), modal = $('device-access-modal');
  let targets = [];
  let busy = false, generation = 0, invitation, view = 'invite', timer;
  const errors = {
    NO_HID: '请先在档案中绑定采集源和具有唯一序列号的键鼠接口。',
    NO_SERIAL_ID: '调试写入需要档案中可唯一识别的串口序列号。',
    NO_TARGET: '请先保存含串口或采集源的调试档案。',
    DIRECT_DISABLED: '请先启动私网直连服务。',
    OFFLINE: '离线服务请使用私网直连邀请。',
    ACCESS_NOT_FOUND: '授权已不存在，请刷新列表。',
    AUTH_REQUIRED: '请先在高级连接设置中启用设备鉴权。',
  };
  const modeLabel = mode => mode === 'session' ? t('本次协助') : t('长期调试');
  function showError(error) {
    const code = error.data?.accessError ?? error.message;
    setText($('access-error'), () => errors[code] ? t(errors[code]) : t('暂时无法管理设备授权，请检查连接后重试。'));
    $('access-error').hidden = false;
  }
  async function action(task) {
    if (busy) return;
    busy = true; modal.setAttribute('aria-busy', 'true'); $('access-error').hidden = true;
    for (const button of modal.querySelectorAll('button, input, select')) button.disabled = true;
    try { await task(); } catch (error) { showError(error); }
    finally {
      busy = false; modal.setAttribute('aria-busy', 'false');
      for (const button of modal.querySelectorAll('button, input, select')) button.disabled = false;
      renderInvitation();
    }
  }
  function renderInvitation() {
    setText($('access-create'), () => invitation ? t('重新生成邀请') : t('生成邀请'));
    if (!invitation) { $('access-invitation').hidden = true; return; }
    const expired = invitation.expiresAt <= Date.now();
    $('access-invitation').hidden = false; $('access-copy').disabled = busy || expired;
    setText($('access-invite-expiry'), () => expired ? t('邀请已过期，请重新生成。')
      : t('邀请仅可使用一次，{0} 前有效。', { 0: new Date(invitation.expiresAt).toLocaleTimeString() }));
    $('access-invite-text').value = expired ? '' : [
      t('请用 endlesst-cli 连接这台 Terminal，授权方式：{0}。', { 0: modeLabel(invitation.mode) }),
      t('执行 endlesst-cli device connect --invite-stdin，通过标准输入传入下方邀请。不要把邀请写入命令参数、日志或仓库。'),
      invitation.invitation,
      t('随后执行 endlesst-cli device status 验证连接。下次直接使用已保存的设备权限。'),
    ].join('\n');
  }
  function row(label, detail, id, buttonLabel) {
    const item = root.createElement('div'); item.className = 'access-client';
    const text = root.createElement('div'), name = root.createElement('strong'), hint = root.createElement('small');
    name.textContent = label; hint.textContent = detail; text.append(name, hint); item.append(text);
    if (buttonLabel) {
      const button = root.createElement('button'); button.type = 'button'; button.textContent = buttonLabel;
      button.dataset.accessId = id;
      button.addEventListener('click', () => { void action(async () => { await rpc.call('access.revoke', { id }); await refresh(); }); });
      item.append(button);
    }
    $('access-clients').append(item);
  }
  async function refresh() {
    const current = generation, value = await rpc.call('access.clients.list');
    if (current !== generation || modal.hidden || view !== 'clients') return;
    $('access-clients').replaceChildren();
    for (const client of value.clients) row(client.name,
      [client.policy ? [client.policy.targetId, ...client.policy.actions].filter(Boolean).join(' · ') : modeLabel(client.mode), client.state === 'revoked' ? t('已撤销') : client.state === 'expired' ? t('已结束')
        : client.expiresAt === null ? client.mode === 'session' ? t('协助中，直到手动结束') : t('有效，直到撤销') : t('{0} 结束', { 0: new Date(client.expiresAt).toLocaleString() })].join(' · '),
      client.id, client.state === 'active' ? client.mode === 'session' ? t('结束协助') : t('撤销权限') : '');
    for (const invite of value.invitations.filter(item => item.state === 'pending')) row(t('尚未使用的邀请'),
      `${modeLabel(invite.mode)} · ${new Date(invite.expiresAt).toLocaleTimeString()}`, invite.id, t('取消邀请'));
    if (!$('access-clients').children.length) setText($('access-clients'), () => t('尚无已授权客户端。'));
  }
  function close() {
    if (busy) return;
    generation++; modal.hidden = true; invitation = undefined; $('access-invite-text').value = ''; clearInterval(timer);
  }
  function open(nextView, focus) {
    if (busy) return;
    generation++; invitation = undefined; view = nextView;
    modal.dataset.returnFocus = focus; modal.hidden = false; $('access-error').hidden = true; $('access-status').textContent = ''; $('access-status').hidden = true;
    $('device-access-invite-panel').hidden = view !== 'invite'; $('device-access-clients-panel').hidden = view !== 'clients';
    $('access-create').hidden = view !== 'invite';
    setText($('device-access-title'), () => view === 'invite' ? t('让 Agent 连接') : t('已授权客户端'));
    modal.querySelector('[name="access-mode"][value="session"]').checked = true;
    if ($('access-scope')) {
      $('access-scope').value = 'legacy'; $('access-restricted').hidden = true;
      $('access-direct').checked = false;
      modal.querySelector('.access-choices').hidden = false;
      for (const hint of modal.querySelectorAll('#device-access-invite-panel > .settings-hint')) hint.hidden = false;
    }
    renderInvitation(); clearInterval(timer);
    timer = setInterval(() => { if (!modal.hidden && !busy) { if (view === 'invite') renderInvitation(); else void refresh().catch(showError); } }, 2000);
    if (view === 'clients') void action(refresh);
    (view === 'clients' ? $('access-refresh') : modal.querySelector('[name="access-mode"]')).focus();
  }
  for (const id of ['platform-agent-pairing', 'help-agent-pairing']) $(id).addEventListener('click', () => {
    $('help-modal').hidden = true; open('invite', 'app-menu-button');
  });
  $('platform-authorized-clients').addEventListener('click', () => open('clients', 'app-menu-button'));
  $('access-create').addEventListener('click', () => { void action(async () => {
    // 每次点击都表示一次明确授权；旧邀请仍可在客户端列表中取消。
    const mode = modal.querySelector('[name="access-mode"]:checked').value;
    const scope = $('access-scope')?.value;
    const params = { mode };
    if (scope && scope !== 'legacy') {
      const target = targets.find(item => item.id === $('access-target').value);
      const minutes = Number($('access-minutes').value);
      const host = scope.startsWith('desktop');
      if ((!host && !target) || !Number.isInteger(minutes) || minutes < 1 || minutes > 43200) throw new Error('INVALID_ARGUMENT');
      if (scope === 'debug' && !target.serial?.serialNumber) throw new Error('NO_SERIAL_ID');
      const actions = [];
      if (host) actions.push(scope);
      else if (scope === 'kvm' || scope === 'video') {
        if (!target.video?.deviceId || (scope === 'kvm' && (!target.hid?.keyboard?.serialNumber || !target.hid?.mouse?.serialNumber)))
          throw new Error('NO_HID');
        actions.push('video.capture', 'video.stream');
        if (scope === 'kvm') actions.push('hid.control');
      } else {
        if (target.serial?.port) actions.push(scope === 'debug' ? 'serial.write' : 'serial.read');
        if (target.video?.deviceId) actions.push('video.capture');
      }
      params.direct = $('access-direct').checked;
      params.mode = 'session';
      params.policy = { targetId: host ? undefined : target.id, durationMs: minutes * 60000, actions };
    }
    invitation = await rpc.call('access.invite.create', params);
    setText($('access-copy'), () => t('复制给 Agent'));
  }); });
  $('access-scope')?.addEventListener('change', () => {
    invitation = undefined; renderInvitation();
    const restricted = $('access-scope').value !== 'legacy';
    $('access-restricted').hidden = !restricted;
    modal.querySelector('.access-choices').hidden = restricted;
    for (const hint of modal.querySelectorAll('#device-access-invite-panel > .settings-hint')) hint.hidden = restricted;
    const host = $('access-scope').value.startsWith('desktop');
    $('access-target').parentElement.hidden = host;
    if (restricted && !host) void action(async () => {
      targets = []; $('access-target').replaceChildren();
      const result = await rpc.call('config.targets.list');
      targets = result.targets.filter(item => item.serial?.port || item.video?.deviceId);
      $('access-target').replaceChildren(...targets.map(item => new Option(item.name, item.id)));
      if (!targets.length) throw new Error('NO_TARGET');
    });
  });
  $('access-restricted')?.addEventListener('input', () => { invitation = undefined; renderInvitation(); });
  $('access-refresh').addEventListener('click', () => { void action(refresh); });
  for (const radio of modal.querySelectorAll('[name="access-mode"]')) radio.addEventListener('change', () => {
    invitation = undefined; $('access-invite-text').value = ''; renderInvitation();
  });
  $('access-copy').addEventListener('click', async () => {
    if (!invitation || invitation.expiresAt <= Date.now()) { renderInvitation(); return; }
    try { await navigator.clipboard.writeText($('access-invite-text').value); setText($('access-copy'), () => t('已复制')); }
    catch { $('access-invite-text').focus(); $('access-invite-text').select(); $('access-status').hidden = false; setText($('access-status'), () => t('请按 Ctrl+C（macOS 为 ⌘C）复制已选中的内容。')); }
  });
  for (const button of modal.querySelectorAll('[data-access-close]')) button.addEventListener('click', close);
  root.addEventListener('keydown', event => { if (event.key === 'Escape' && !modal.hidden) close(); });
  onLanguageChange(() => { renderInvitation(); if (!modal.hidden && view === 'clients' && !busy) void refresh().catch(showError); });
  root.defaultView?.addEventListener('pagehide', () => clearInterval(timer), { once: true });
}
