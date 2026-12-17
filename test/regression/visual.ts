import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { output } from './lab.js';

/** 仅传入签发邀请前的对话框或模拟板卡页面。浏览器解码 PNG，避免引入额外图像库。 */
export async function verifyScreenshot(browser: Browser, name: string, png: Buffer) {
  const path = join('test/regression/screenshots', name + '.png');
  await writeFile(join(output, name + '.png'), png);
  if (process.env.ENDLESST_UPDATE_SCREENSHOTS === '1' && !process.env.CI) {
    await writeFile(path, png);
    return;
  }
  const reference = await readFile(path);
  const page = await browser.newPage();
  try {
    const result = await page.evaluate(async ([before, after]) => {
      async function decode(bytes: string) {
        const image = new Image();
        image.src = 'data:image/png;base64,' + bytes;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width; canvas.height = image.height;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, image.width, image.height);
      }
      const a = await decode(before), b = await decode(after);
      if (a.width !== b.width || a.height !== b.height) return { different: 1, width: b.width, height: b.height };
      let changed = 0;
      for (let i = 0; i < a.data.length; i += 4) {
        if (Math.max(...[0, 1, 2].map(n => Math.abs(a.data[i+n] - b.data[i+n]))) > 40) changed++;
      }
      return { different: changed / (a.width * a.height), width: b.width, height: b.height };
    }, [reference.toString('base64'), png.toString('base64')]);
    if (result.different > 0.015) throw new Error(name + ' 截图超出 1.5% 容差 ' + JSON.stringify(result));
  } finally { await page.close(); }
}
