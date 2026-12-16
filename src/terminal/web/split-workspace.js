import { clampSplitRatio, restoreTabGroups, syncTabGroups, translateTabGroups, tabGroups, groupPorts, findTabGroup,
  groupLayoutKey, moveGroupTab, moveTabGroup, removeGroupTab, splitGroupTabs } from './split-layout.js';

const STORAGE_KEY = 'endless-terminal.tab-groups.v1';
const GUTTER_SIZE = 7;

export function createSplitWorkspace({ container, tabs, fit, t, focus, enable }) {
  let storage;
  try { storage = globalThis.localStorage; } catch {}
  const read = key => { try { return storage?.getItem(key); } catch { return null; } };
  let tree = null;
  try { tree = restoreTabGroups(JSON.parse(read(STORAGE_KEY) || read('endless-terminal.split-layout.v1'))); } catch {}
  // 会话目录异步到达：保留完整模板，等服务端身份匹配后再写回。
  let restoreTemplate = tree, signature = '', mountedKey = null, rootElement = null;
  let panes = new Map(), tabElements = new Map(), instances = [], enabled = false, wasSplit = false, fitFrame = 0;
  let draggedPort = null, draggedGroup = false;
  const host = container.parentElement;
  const indicator = document.createElement('div');
  indicator.id = 'split-drop-indicator'; indicator.hidden = true; container.appendChild(indicator);

  function requestFit() {
    if (fitFrame) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      const outer = container.getBoundingClientRect();
      for (const element of container.querySelectorAll('.tab-group')) {
        const bounds = element.getBoundingClientRect();
        element.classList.toggle('window-controls-host', bounds.top <= outer.top + 1 && bounds.right >= outer.right - 1);
        element.classList.toggle('workspace-sidebar-host', bounds.top <= outer.top + 1 && bounds.left <= outer.left + 1);
      }
      fit();
    });
  }
  function save() {
    if (restoreTemplate) return;
    const aliases = new Map([...panes].map(([port, pane]) => [port, pane.dataset.layoutKey || port]));
    try { storage?.setItem(STORAGE_KEY, JSON.stringify({ version: 2, root: translateTabGroups(tree, aliases) })); } catch {}
  }
  function persist() { restoreTemplate = null; save(); }
  function labelGutter(gutter) {
    gutter.setAttribute('aria-label', t('Resize panes'));
    gutter.title = t('Drag to resize. Double-click to balance panes.');
  }
  function unmount() {
    for (const instance of instances.reverse()) instance.destroy();
    instances = [];
    // 只移动 DOM，不重建终端、视频订阅或标签事件。
    for (const pane of panes.values()) container.appendChild(pane);
    if (tabs) for (const tab of tabElements.values()) tabs.appendChild(tab);
    rootElement?.remove(); rootElement = null; mountedKey = null;
  }
  function groupElement(group) {
    const element = document.createElement('section');
    element.className = 'tab-group'; element.dataset.group = group.tabs[0];
    element.setAttribute('role', 'group'); element.setAttribute('aria-label', t('Session group'));
    const header = document.createElement('header'); header.className = 'group-tab-strip';
    header.draggable = true;
    header.title = t('Drag tabs to an edge to split or to the center to merge.');
    const list = document.createElement('div'); list.className = 'group-tabs'; list.setAttribute('role', 'tablist');
    list.setAttribute('aria-label', t('Sessions'));
    for (const port of group.tabs) { const tab = tabElements.get(port); if (tab) list.appendChild(tab); }
    header.appendChild(list);
    if (tabs) {
      const add = document.createElement('button'); add.type = 'button'; add.className = 'icon-button';
      add.dataset.sessionAction = 'new'; add.title = t('New session'); add.setAttribute('aria-label', t('New session'));
      add.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-plus"/></svg>';
      add.addEventListener('click', () => focus(group.active)); header.appendChild(add);
      const merge = document.createElement('button'); merge.type = 'button'; merge.className = 'icon-button group-merge';
      merge.title = t('Merge pane'); merge.setAttribute('aria-label', t('Merge pane'));
      merge.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-merge"/></svg>';
      merge.addEventListener('click', () => {
        const groups = tabGroups(tree), index = groups.indexOf(group);
        const target = groups[index - 1] || groups[index + 1];
        if (!target) return;
        tree = moveTabGroup(tree, group.active, target.active); mountedKey = null; persist(); focus(group.active);
      }); header.appendChild(merge);
    }
    header.addEventListener('dragstart', event => {
      if (event.target.closest('.tab, button')) return;
      startDrag(event, group.active, true);
    });
    header.addEventListener('dragend', endDrag);
    const body = document.createElement('div'); body.className = 'group-body';
    for (const port of group.tabs) body.appendChild(panes.get(port));
    element.append(header, body);
    return element;
  }
  function mount() {
    const branches = [];
    function build(node) {
      if (node.tabs) return groupElement(node);
      const element = document.createElement('div'); element.className = `split-node split-${node.axis}`;
      const children = [build(node.first), build(node.second)];
      branches.push({ node, children }); element.append(...children); return element;
    }
    rootElement = build(tree); rootElement.classList.add('split-root'); container.appendChild(rootElement);
    for (const { node, children } of branches) {
      const direction = node.axis === 'rows' ? 'vertical' : 'horizontal';
      let gutter, instance;
      const aria = () => gutter.setAttribute('aria-valuenow', String(Math.round(node.ratio * 100)));
      const resize = ratio => {
        node.ratio = clampSplitRatio(ratio); instance.setSizes([node.ratio * 100, (1 - node.ratio) * 100]);
        aria(); persist(); requestFit();
      };
      instance = globalThis.Split(children, {
        direction, sizes: [node.ratio * 100, (1 - node.ratio) * 100], minSize: 0, gutterSize: GUTTER_SIZE, snapOffset: 0,
        gutter: () => {
          gutter = document.createElement('div'); gutter.className = `gutter gutter-${direction}`; gutter.tabIndex = 0;
          gutter.setAttribute('role', 'separator'); gutter.setAttribute('aria-orientation', node.axis === 'columns' ? 'vertical' : 'horizontal');
          labelGutter(gutter); gutter.setAttribute('aria-valuemin', '5'); gutter.setAttribute('aria-valuemax', '95');
          gutter.addEventListener('dblclick', event => { event.preventDefault(); resize(0.5); });
          gutter.addEventListener('keydown', event => {
            const negative = node.axis === 'columns' ? 'ArrowLeft' : 'ArrowUp', positive = node.axis === 'columns' ? 'ArrowRight' : 'ArrowDown';
            if (event.key !== negative && event.key !== positive) return;
            event.preventDefault(); event.stopPropagation();
            resize(node.ratio + (event.key === negative ? -1 : 1) * (event.shiftKey ? 0.1 : 0.02));
          }); aria(); return gutter;
        },
        onDrag: sizes => {
          const ratio = clampSplitRatio(sizes[0] / 100);
          if (Math.abs(ratio * 100 - sizes[0]) > 0.01) instance.setSizes([ratio * 100, (1 - ratio) * 100]);
          node.ratio = ratio; aria(); requestFit();
        },
        onDragEnd: sizes => resize(sizes[0] / 100),
      }); instances.push(instance);
    }
  }
  function sync(nextPanes, activePort, split) {
    panes = new Map(nextPanes.map(pane => [pane.dataset.port, pane]));
    tabElements = new Map([...host.querySelectorAll('.tab')].map(tab => [tab.dataset.port, tab]));
    const ports = [...panes.keys()];
    const nextSignature = JSON.stringify([...ports].sort().map(port => [port, panes.get(port).dataset.layoutKey || port]));
    const restoring = !!restoreTemplate;
    if (signature !== nextSignature) {
      const aliases = new Map([...panes].map(([port, pane]) => [pane.dataset.layoutKey || port, port]));
      tree = syncTabGroups(restoreTemplate ? translateTabGroups(restoreTemplate, aliases) : tree, ports, activePort);
      signature = nextSignature;
      if (restoreTemplate && groupPorts(restoreTemplate).every(port => aliases.has(port))) restoreTemplate = null;
    }
    if (split && !wasSplit && tabGroups(tree).length === 1) tree = splitGroupTabs(tree);
    wasSplit = split;
    const selected = findTabGroup(tree, activePort);
    if (selected && !restoring) selected.active = activePort;
    if (restoring && selected && selected.active !== activePort) queueMicrotask(() => { if (panes.has(selected.active)) focus(selected.active); });
    enabled = split && tabGroups(tree).length > 1;
    container.classList.toggle('split-view', enabled);
    const key = enabled ? `${signature}:${groupLayoutKey(tree)}` : `single:${signature}`;
    if (key !== mountedKey) {
      const focused = document.activeElement, keepFocus = [...panes.values()].some(pane => pane.contains(focused));
      unmount();
      if (enabled && typeof globalThis.Split === 'function') mount();
      if (keepFocus && focused.isConnected) focused.focus({ preventScroll: true });
      mountedKey = key; requestFit();
    }
    for (const [port, pane] of panes) {
      const group = findTabGroup(tree, port), visible = enabled ? group?.active === port : port === activePort;
      pane.hidden = !visible; pane.classList.toggle('active', port === activePort);
      const tab = tabElements.get(port);
      tab?.classList.toggle('active', visible); tab?.classList.toggle('focused', port === activePort);
      tab?.setAttribute('aria-selected', String(visible));
    }
    for (const element of container.querySelectorAll('.tab-group')) {
      const group = findTabGroup(tree, element.dataset.group);
      element.classList.toggle('active', !!group?.tabs.includes(activePort));
    }
    save();
  }
  function endDrag() {
    draggedPort = null; draggedGroup = false;
    document.body.classList.remove('split-dragging'); container.classList.remove('split-drop-active'); indicator.hidden = true;
    for (const tab of host.querySelectorAll('.drop-before, .drop-after')) tab.classList.remove('drop-before', 'drop-after');
  }
  function startDrag(event, port, wholeGroup = false) {
    if (event.target.closest?.('.tab-close')) { event.preventDefault(); return; }
    draggedPort = port; draggedGroup = wholeGroup;
    if (event.dataTransfer) { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', port); }
    document.body.classList.add('split-dragging');
  }
  function dropTarget(event) {
    if (!draggedPort || panes.size < 2) return null;
    const bar = event.target.closest?.('.group-tab-strip, #tab-strip');
    const element = event.target.closest?.('.tab-group');
    const pane = event.target.closest?.('.terminal-pane') || (!enabled ? [...panes.values()].find(pane => !pane.hidden) : null);
    const target = element?.dataset.group || (bar ? bar.querySelector('.tab')?.dataset.port : pane?.dataset.port);
    const group = findTabGroup(tree, target), source = findTabGroup(tree, draggedPort);
    if (!group || !source) return null;
    const rect = (element || pane)?.getBoundingClientRect();
    if (!rect?.width || !rect.height) return null;
    if (bar) {
      const tab = event.target.closest('.tab'), r = tab?.getBoundingClientRect();
      const after = r && event.clientX > r.left + r.width / 2;
      const index = tab ? group.tabs.indexOf(tab.dataset.port) : -1;
      return { group, rect, side: 'center', before: tab ? group.tabs[index + (after ? 1 : 0)] ?? null : null, tab, after };
    }
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    const edges = [['left', x], ['right', 1 - x], ['top', y], ['bottom', 1 - y]].sort((a, b) => a[1] - b[1]);
    const side = edges[0][1] < 0.25 ? edges[0][0] : 'center';
    if (source === group && (draggedGroup || source.tabs.length === 1 || side === 'center')) return null;
    return { group, rect, side };
  }
  host.addEventListener('dragover', event => {
    const target = dropTarget(event); indicator.hidden = !target || !!target.tab;
    container.classList.toggle('split-drop-active', !!target);
    for (const tab of host.querySelectorAll('.drop-before, .drop-after')) tab.classList.remove('drop-before', 'drop-after');
    if (!target) return;
    event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (target.tab) { target.tab.classList.add(target.after ? 'drop-after' : 'drop-before'); return; }
    const { rect, side } = target, bounds = container.getBoundingClientRect();
    Object.assign(indicator.style, {
      left: `${rect.left - bounds.left + (side === 'right' ? rect.width / 2 : 0)}px`,
      top: `${rect.top - bounds.top + (side === 'bottom' ? rect.height / 2 : 0)}px`,
      width: `${side === 'left' || side === 'right' ? rect.width / 2 : rect.width}px`,
      height: `${side === 'top' || side === 'bottom' ? rect.height / 2 : rect.height}px`,
    }); indicator.dataset.side = side;
  });
  host.addEventListener('dragleave', event => {
    if (!host.contains(event.relatedTarget)) { indicator.hidden = true; container.classList.remove('split-drop-active'); }
  });
  host.addEventListener('drop', event => {
    const target = dropTarget(event), port = draggedPort;
    if (!target) { endDrag(); return; }
    event.preventDefault();
    tree = draggedGroup ? moveTabGroup(tree, port, target.group.tabs[0], target.side)
      : moveGroupTab(tree, port, target.group.tabs[0], target.side, target.before);
    mountedKey = null; persist(); endDrag(); if (target.side !== 'center') enable(); focus(port);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && draggedPort) { event.preventDefault(); endDrag(); }
  }, true);
  if (typeof ResizeObserver === 'function') new ResizeObserver(requestFit).observe(container);
  return {
    sync, startDrag, endDrag,
    refreshLabels() {
      for (const group of container.querySelectorAll('.tab-group')) group.ariaLabel = t('Session group');
      for (const list of container.querySelectorAll('.group-tabs')) list.ariaLabel = t('Sessions');
      for (const gutter of container.querySelectorAll('.gutter')) labelGutter(gutter);
      for (const header of container.querySelectorAll('.group-tab-strip')) header.title = t('Drag tabs to an edge to split or to the center to merge.');
      for (const button of container.querySelectorAll('.group-merge')) button.title = button.ariaLabel = t('Merge pane');
      for (const button of container.querySelectorAll('.group-tab-strip [data-session-action]')) button.title = button.ariaLabel = t('New session');
    },
    remove(port) {
      const group = findTabGroup(tree, port), groups = tabGroups(tree), index = groups.indexOf(group);
      const remaining = group?.tabs.find(tab => tab !== port), neighbor = groups[index - 1] || groups[index + 1];
      tree = removeGroupTab(tree, port);
      const next = remaining ? findTabGroup(tree, remaining)?.active : neighbor?.active;
      persist(); return next;
    },
  };
}
