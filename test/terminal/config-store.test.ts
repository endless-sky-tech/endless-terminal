import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppConfigStore } from '../../src/terminal/config/store.js';

describe('AppConfigStore', () => {
  it('repairs legacy GB18030/UTF-8 mojibake command names', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'endless-config-store-test-'));
    const configPath = join(configDir, 'svr-config.json');
    const store = new AppConfigStore(configPath);

    try {
      await writeFile(configPath, JSON.stringify({
        commands: [
          {
            id: 'inner-login',
            name: '鍐呯-login',
            type: 'macro',
            steps: [{ data: 'root\r', delay: 100 }],
          },
          {
            id: 'micro-ifconfig',
            name: '鏄惧井-ifconfig',
            type: 'macro',
            steps: [{ data: 'ifconfig\r', delay: 100 }],
          },
        ],
      }), 'utf-8');

      await expect(store.readCommands()).resolves.toEqual([
        {
          id: 'inner-login',
          name: '内窥-login',
          type: 'macro',
          steps: [{ data: 'root\r', delay: 100 }],
        },
        {
          id: 'micro-ifconfig',
          name: '显微-ifconfig',
          type: 'macro',
          steps: [{ data: 'ifconfig\r', delay: 100 }],
        },
      ]);

      await store.writeCommands([
        {
          id: 'inner-run',
          name: '鍐呯-run',
          type: 'macro',
          steps: [{ data: '/home/app\r', delay: 100 }],
        },
      ]);
      const written = JSON.parse(await readFile(configPath, 'utf-8'));
      expect(written.commands[0].name).toBe('内窥-run');
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('并发修改不同配置段时保留全部更新', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'endless-config-store-test-'));
    const configPath = join(configDir, 'svr-config.json');
    const store = new AppConfigStore(configPath);
    try {
      await Promise.all([
        store.writeSerialProfile('COM3', { defaultLineEnding: 'crlf' }),
        store.writeAgentConfig({ enabled: false, cloudUrl: '', cloudToken: '', name: 'bench' }),
        store.writeCommands([{ id: '1', name: 'status', type: 'macro', steps: [{ data: 'status', delay: 0 }] }]),
      ]);
      const saved = JSON.parse(await readFile(configPath, 'utf8'));
      expect(saved.serialProfiles.COM3.defaultLineEnding).toBe('crlf');
      expect(saved.agent.name).toBe('bench');
      expect(saved.commands).toHaveLength(1);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
