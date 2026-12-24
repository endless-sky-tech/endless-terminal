import { chromium } from 'playwright';

export async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    // 仅在日检缺少浏览器文件时回退，启动崩溃等错误仍须上报。
    if (process.env.ENDLESST_TEST_CHROME_FALLBACK !== '1' ||
        !(error instanceof Error) || !error.message.includes("Executable doesn't exist at")) throw error;
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    console.info('Playwright 浏览器缺失，日检使用本机 Chrome', browser.version());
    return browser;
  }
}
