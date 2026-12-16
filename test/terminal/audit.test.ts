import { describe, expect, it } from 'vitest';
import { OperationJournal } from '../../src/terminal/services/audit.js';

function eventOf(requestId: string): Parameters<OperationJournal['record']>[0] {
  return {
    phase: 'started', requestId, traceId: `trace-${requestId}`,
    method: 'serial.write', startedAt: new Date().toISOString(),
  };
}

describe('仅存内存的最近操作', () => {
  it('持续记录时最多保留最近 500 条事件', () => {
    const journal = new OperationJournal();
    for (let i = 0; i < 20000; i++) journal.record(eventOf(`burst-${i}`));
    expect(journal.recent(500)).toHaveLength(500);
    expect(journal.recent(500)[0].requestId).toBe('burst-19500');
    expect(journal.recent(1)[0].requestId).toBe('burst-19999');
  });

  it('新实例不继承上一次运行的操作记录', () => {
    const previous = new OperationJournal();
    previous.record(eventOf('previous-run'));
    expect(new OperationJournal().recent()).toEqual([]);
    expect(previous.recent()).toHaveLength(1);
  });
});
