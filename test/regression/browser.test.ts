import { afterEach, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { launchBrowser } from './browser.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('日检缺少默认浏览器时使用本机 Chrome', async () => {
  vi.stubEnv('ENDLESST_TEST_CHROME_FALLBACK', '1');
  const chrome = { version: () => 'test' } as Browser;
  const launch = vi.spyOn(chromium, 'launch')
    .mockRejectedValueOnce(new Error("Executable doesn't exist at /mock"))
    .mockResolvedValueOnce(chrome);
  expect(await launchBrowser()).toBe(chrome);
  expect(launch).toHaveBeenNthCalledWith(1, { headless: true });
  expect(launch).toHaveBeenNthCalledWith(2, { channel: 'chrome', headless: true });
});

it.each([['1', 'browser crashed'], [undefined, "Executable doesn't exist at /mock"]])(
  '启动异常或未启用回退时保留原错误 %s %s', async (enabled, message) => {
    vi.stubEnv('ENDLESST_TEST_CHROME_FALLBACK', enabled);
    const error = new Error(message);
    const launch = vi.spyOn(chromium, 'launch').mockRejectedValue(error);
    await expect(launchBrowser()).rejects.toBe(error);
    expect(launch).toHaveBeenCalledTimes(1);
  });
