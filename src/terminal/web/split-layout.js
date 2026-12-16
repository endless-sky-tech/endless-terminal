export const clampSplitRatio = ratio => Math.max(0.05, Math.min(0.95, Number.isFinite(ratio) ? ratio : 0.5));

const sides = new Set(['left', 'right', 'top', 'bottom', 'center']);
const branch = (axis, ratio, first, second) => !first ? second : !second ? first : { axis, ratio, first, second };
export const tabGroups = node => !node ? [] : node.tabs ? [node] : [...tabGroups(node.first), ...tabGroups(node.second)];
export const groupPorts = node => tabGroups(node).flatMap(group => group.tabs);
export const findTabGroup = (root, port) => tabGroups(root).find(group => group.tabs.includes(port));
export const groupLayoutKey = node => !node ? '' : node.tabs ? JSON.stringify(node.tabs) : `${node.axis}(${groupLayoutKey(node.first)},${groupLayoutKey(node.second)})`;

/** 校验新分组布局，并将旧版每窗格一个会话的布局转为单标签组。 */
export function restoreTabGroups(value) {
  if (value?.version !== 1 && value?.version !== 2) return null;
  const seen = new Set();
  let visited = 0;
  function read(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 32 || ++visited > 255) return null;
    const source = value.version === 1 && typeof node.port === 'string' ? [node.port] : node.tabs;
    if (Array.isArray(source)) {
      const tabs = source.filter(port => {
        if (typeof port !== 'string' || !port || port.length > 512 || seen.has(port)) return false;
        seen.add(port); return true;
      });
      return tabs.length ? { tabs, active: tabs.includes(node.active) ? node.active : tabs[0] } : null;
    }
    if (node.axis !== 'columns' && node.axis !== 'rows') return null;
    return branch(node.axis, clampSplitRatio(node.ratio), read(node.first, depth + 1), read(node.second, depth + 1));
  }
  return read(value.root);
}

export function translateTabGroups(node, aliases) {
  if (!node) return null;
  if (node.tabs) return { tabs: node.tabs.map(port => aliases.get(port) || port), active: aliases.get(node.active) || node.active };
  return { ...node, first: translateTabGroups(node.first, aliases), second: translateTabGroups(node.second, aliases) };
}
function mapGroups(node, transform) {
  if (!node) return null;
  if (node.tabs) return transform(node);
  const first = mapGroups(node.first, transform), second = mapGroups(node.second, transform);
  return first === node.first && second === node.second ? node : branch(node.axis, node.ratio, first, second);
}
export function removeGroupTab(root, port) {
  return mapGroups(root, group => {
    const index = group.tabs.indexOf(port);
    if (index < 0) return group;
    const tabs = group.tabs.filter(tab => tab !== port);
    return tabs.length ? { tabs, active: group.active === port ? tabs[Math.min(index, tabs.length - 1)] : group.active } : null;
  });
}

/** 新会话加入当前标签组；后台到达的会话不抢占组内活动标签。 */
export function syncTabGroups(root, ports, activePort) {
  const wanted = new Set(ports);
  let next = mapGroups(root, group => {
    const tabs = group.tabs.filter(port => wanted.has(port));
    if (tabs.length === group.tabs.length) return group;
    return tabs.length ? { tabs, active: tabs.includes(group.active) ? group.active : tabs[0] } : null;
  });
  const present = new Set(groupPorts(next)), added = ports.filter(port => !present.has(port));
  if (!next) return added.length ? { tabs: added, active: added.includes(activePort) ? activePort : added[0] } : null;
  if (added.length) {
    const target = findTabGroup(next, activePort) || tabGroups(next).at(-1);
    next = mapGroups(next, group => group === target ? { ...group, tabs: [...group.tabs, ...added] } : group);
  }
  return next;
}

function attach(root, target, moved, side) {
  return mapGroups(root, group => {
    if (!group.tabs.includes(target)) return group;
    if (side === 'center') return { tabs: [...group.tabs, ...moved.tabs], active: moved.active };
    const before = side === 'left' || side === 'top';
    return branch(side === 'left' || side === 'right' ? 'columns' : 'rows', 0.5, before ? moved : group, before ? group : moved);
  });
}
export function moveGroupTab(root, port, target, side, beforePort) {
  const source = findTabGroup(root, port), destination = findTabGroup(root, target);
  if (!sides.has(side) || !source || !destination) return root;
  if (source === destination && side === 'center') {
    if (beforePort === port || beforePort === undefined) return root;
    return mapGroups(root, group => {
      if (group !== source) return group;
      const tabs = group.tabs.filter(tab => tab !== port), index = tabs.indexOf(beforePort);
      tabs.splice(index < 0 ? tabs.length : index, 0, port);
      return { tabs, active: port };
    });
  }
  if (source === destination && source.tabs.length === 1) return root;
  const anchor = destination.tabs.find(tab => tab !== port);
  if (!anchor) return root;
  let next = attach(removeGroupTab(root, port), anchor, { tabs: [port], active: port }, side);
  if (side === 'center' && beforePort !== undefined) next = moveGroupTab(next, port, anchor, 'center', beforePort);
  return next;
}
export function moveTabGroup(root, sourcePort, target, side = 'center') {
  const source = findTabGroup(root, sourcePort), destination = findTabGroup(root, target);
  if (!source || !destination || source === destination || !sides.has(side)) return root;
  return attach(mapGroups(root, group => group === source ? null : group), target, source, side);
}

/** 显式开启分屏时，将尚未拆开的标签组均分为单标签窗格。 */
export function splitGroupTabs(root) {
  if (!root?.tabs || root.tabs.length < 2) return root;
  function build(tabs) {
    return tabs.length === 1 ? { tabs, active: tabs[0] }
      : branch('columns', 1 / tabs.length, { tabs: [tabs[0]], active: tabs[0] }, build(tabs.slice(1)));
  }
  return build(root.tabs);
}
