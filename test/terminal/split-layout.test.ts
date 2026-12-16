import { describe, expect, it } from 'vitest';
import { restoreTabGroups, syncTabGroups, translateTabGroups, tabGroups, groupPorts, findTabGroup,
  moveGroupTab, moveTabGroup, removeGroupTab, splitGroupTabs } from '../../src/terminal/web/split-layout.js';

const group = (...tabs: string[]) => ({ tabs, active: tabs[0] });
const pair = () => ({ axis: 'columns', ratio: 0.6, first: group('a', 'b'), second: group('c') });

describe('窗格标签组', () => {
  it('迁移旧分屏并保留局部方向和比例', () => {
    expect(restoreTabGroups({ version: 1, root: { axis: 'rows', ratio: 0.7, first: { port: 'a' }, second: { port: 'b' } } }))
      .toEqual({ axis: 'rows', ratio: 0.7, first: group('a'), second: group('b') });
  });
  it('校验重复标签、活动标签及损坏的分支', () => {
    expect(restoreTabGroups({ version: 2, root: { axis: 'columns', ratio: 3,
      first: { tabs: ['a', '', 'a', 42], active: 'missing' }, second: group('a', 'b') } }))
      .toEqual({ axis: 'columns', ratio: 0.95, first: group('a'), second: group('b') });
    expect(restoreTabGroups({ version: 3, root: group('a') })).toBeNull();
  });
  it('新会话进入活动组，后台加入不抢占当前标签', () => {
    const root = syncTabGroups(pair(), ['a', 'b', 'c', 'd'], 'b');
    expect(findTabGroup(root, 'd')).toEqual(group('a', 'b', 'd'));
    expect(root.ratio).toBe(0.6);
    expect(tabGroups(root)).toHaveLength(2);
  });
  it('未改变的组保持身份，分隔线可以继续操作原节点', () => {
    const root = pair();
    expect(syncTabGroups(root, ['a', 'b', 'c'], 'a')).toBe(root);
  });
  it('同组标签可重新排序，拖回原位不改变布局', () => {
    const root = moveGroupTab(group('a', 'b', 'c'), 'c', 'a', 'center', 'a');
    expect(root.tabs).toEqual(['c', 'a', 'b']);
    expect(moveGroupTab(root, 'c', 'a', 'center', 'c')).toBe(root);
    expect(moveGroupTab(root, 'c', 'a', 'center', null).tabs).toEqual(['a', 'b', 'c']);
  });
  it('可将当前组中的一个标签拖到边缘拆分', () => {
    const root = moveGroupTab(group('a', 'b'), 'b', 'a', 'bottom');
    expect(root).toEqual({ axis: 'rows', ratio: 0.5, first: group('a'), second: group('b') });
    expect(moveGroupTab(group('a'), 'a', 'a', 'bottom')).toEqual(group('a'));
  });
  it('跨组中心拖放合并标签并自动收拢空组', () => {
    const root = moveGroupTab(pair(), 'c', 'a', 'center');
    expect(root).toEqual({ tabs: ['a', 'b', 'c'], active: 'c' });
  });
  it('跨组移动不改变源组其他标签的活动状态', () => {
    const root = moveGroupTab(pair(), 'b', 'c', 'center', 'c');
    expect(root.first).toEqual(group('a'));
    expect(root.second).toEqual({ tabs: ['b', 'c'], active: 'b' });
  });
  it('可整体移动或合并窗格而不丢失组内标签', () => {
    expect(moveTabGroup(pair(), 'a', 'c')).toEqual({ tabs: ['c', 'a', 'b'], active: 'a' });
    const root = moveTabGroup(pair(), 'a', 'c', 'bottom');
    expect(root.axis).toBe('rows');
    expect(root.second).toEqual(group('a', 'b'));
    expect(groupPorts(root)).toEqual(['c', 'a', 'b']);
  });
  it('关闭标签选择相邻标签，关闭最后一个标签收拢父分支', () => {
    expect(removeGroupTab(group('a', 'b'), 'a')).toEqual(group('b'));
    expect(removeGroupTab({ tabs: ['a', 'b', 'c'], active: 'b' }, 'b')).toEqual({ tabs: ['a', 'c'], active: 'c' });
    expect(removeGroupTab(pair(), 'c')).toEqual(group('a', 'b'));
    expect(removeGroupTab(group('a'), 'a')).toBeNull();
  });
  it('显式分屏均分现有标签，保留已有嵌套布局', () => {
    const root = splitGroupTabs(group('a', 'b', 'c'));
    expect(root.ratio).toBe(1 / 3);
    expect(tabGroups(root).map(item => item.tabs)).toEqual([['a'], ['b'], ['c']]);
    expect(splitGroupTabs(root)).toBe(root);
  });
  it('按稳定会话身份保存标签顺序和组内活动标签', () => {
    const root = { tabs: ['old-a', 'old-b'], active: 'old-b' };
    const saved = translateTabGroups(root, new Map([['old-a', 'session:a'], ['old-b', 'session:b']]));
    const restored = translateTabGroups(saved, new Map([['session:a', 'new-a'], ['session:b', 'new-b']]));
    expect(restored).toEqual({ tabs: ['new-a', 'new-b'], active: 'new-b' });
  });
  it('拒绝不存在的标签和未知拖放位置', () => {
    const root = pair();
    expect(moveGroupTab(root, 'missing', 'a', 'left')).toBe(root);
    expect(moveTabGroup(root, 'a', 'c', 'unknown')).toBe(root);
    expect(moveTabGroup(root, 'a', 'b', 'center')).toBe(root);
  });
});
