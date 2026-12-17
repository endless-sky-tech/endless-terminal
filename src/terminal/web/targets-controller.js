import { t, setText } from './i18n.js';
export function createTargetsController({ rpc, capture, apply }) {
  const byId = id => document.getElementById(id);
  const modal = byId('targets-modal'), select = byId('target-select'), name = byId('target-name');
  const save = byId('target-save'), use = byId('target-apply'), remove = byId('target-delete');
  const error = byId('target-error'), status = byId('target-status'), confirmation = byId('target-delete-confirm');
  let targets = [], busy = false, loaded = false, generation = 0;
  const selected = () => targets.find(target => target.id === select.value);
  function controls() {
    select.disabled = busy || !loaded; name.disabled = busy || !loaded;
    save.disabled = busy || !loaded; use.disabled = remove.disabled = busy || !selected();
    byId('target-delete-confirm-button').disabled = busy;
    byId('target-delete-cancel').disabled = busy;
  }
  function render(id = '') {
    select.replaceChildren(new Option(t('新建档案'), ''), ...targets.map(target => new Option(target.name, target.id)));
    select.value = id; fill();
  }
  function fill() {
    const target = selected(); name.value = target?.name || '';
    byId('target-board').value = target?.boardId || '';
    byId('target-firmware').value = target?.firmware || '';
    confirmation.hidden = true; error.hidden = true; setText(status, () => '');
    setText(byId('target-summary'), () => target ? [target.serial && t("Serial {0} · {1}", { 0: target.serial.port, 1: target.serial.baudRate }), target.video && t("Video {0}", { 0: target.video.name || target.video.deviceId }),
      (target.hid?.keyboard.port || target.hid?.mouse.port) && t('HID 已配置'), target.ssh && `SSH ${target.ssh.username}@${target.ssh.host}`, target.telnet && `Telnet ${target.telnet.host}:${target.telnet.port}`, target.commandIds?.length && t("{0} actions", { 0: target.commandIds.length })].filter(Boolean).join('；') || t('尚未设置连接参数') : t('先在新建会话的对话框里填好串口、SSH 等参数并配置 HID，再保存当前配置。'));
    setText(save, () => target ? t('更新为当前配置') : t('保存当前配置')); controls();
  }
  function close() { if (!busy) { generation++; modal.hidden = true; } }
  function failure(err) {
    setText(error, () => err.message?.includes('name already exists') ? t('已有同名档案，请换一个名称。')
      : err.message?.includes('limit reached') ? t('最多保存 100 份档案，请先删除不再使用的档案。') : err.message);
    error.hidden = false;
  }
  async function run(operation) {
    if (busy || !loaded) return;
    busy = true; error.hidden = true; setText(status, () => t('正在处理…')); controls();
    try { await operation(); }
    catch (err) { setText(status, () => ''); failure(err); }
    finally { busy = false; controls(); }
  }
  // 菜单“会话 → 调试档案”和侧栏入口打开同一个窗口。
  const open = async () => {
    const current = ++generation; modal.hidden = false; loaded = false; error.hidden = true; setText(status, () => t('正在读取…')); controls();
    try {
      const result = await rpc.call('config.targets.list'); if (current !== generation) return;
      targets = result.targets; loaded = true; render(); name.focus();
    } catch (err) { if (current === generation) { setText(status, () => ''); failure(err); } }
  };
  for (const id of ['session-targets', 'session-profiles']) byId(id).addEventListener('click', open);
  modal.querySelectorAll('[data-modal-close]').forEach(button => button.addEventListener('click', close));
  select.addEventListener('change', fill);
  save.addEventListener('click', () => void run(async () => {
    const title = name.value.trim(); if (!title) throw new Error(t('请为档案填写一个名称。'));
    const target = { ...await capture(), power: selected()?.power,
      boardId: byId('target-board').value.trim() || undefined, firmware: byId('target-firmware').value.trim() || undefined, id: selected()?.id || crypto.randomUUID(), name: title };
    const video = selected()?.video;
    if (video?.activeArea && video.deviceId === target.video?.deviceId) target.video.activeArea = video.activeArea;
    const result = await rpc.call('config.targets.save', { target });
    targets = [...targets.filter(value => value.id !== result.target.id), result.target]; render(result.target.id); setText(status, () => t('已保存，下次可直接选择这个档案。'));
  }));
  use.addEventListener('click', () => void run(async () => { await apply(selected()); modal.hidden = true; }));
  remove.addEventListener('click', () => { confirmation.hidden = false; byId('target-delete-cancel').focus(); });
  byId('target-delete-cancel').addEventListener('click', () => { confirmation.hidden = true; remove.focus(); });
  byId('target-delete-confirm-button').addEventListener('click', () => void run(async () => {
    const target = selected(); await rpc.call('config.targets.delete', { id: target.id });
    targets = targets.filter(value => value.id !== target.id); render(); setText(status, () => t('档案已删除。'));
  }));
}
