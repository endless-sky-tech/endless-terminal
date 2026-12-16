import { describe, expect, it } from 'vitest';
import { fitMouseAbsoluteDimensions } from '../../src/terminal/hid/calibration.js';

describe('HID mouse calibration', () => {
  it('fits CH9329 absolute dimensions from observed HDMI pointer positions', () => {
    const fit = fitMouseAbsoluteDimensions([
      { absolute: { x: 480, y: 360 }, observed: { x: 243, y: 183 } },
      { absolute: { x: 1920, y: 1080 }, observed: { x: 963, y: 543 } },
      { absolute: { x: 3360, y: 1800 }, observed: { x: 1683, y: 903 } },
      { absolute: { x: 3360, y: 360 }, observed: { x: 1683, y: 183 } },
      { absolute: { x: 480, y: 1800 }, observed: { x: 243, y: 903 } },
    ], { width: 1920, height: 1080 });

    expect(fit.absoluteWidth).toBe(3840);
    expect(fit.absoluteHeight).toBe(2160);
    expect(fit.maxErrorPx).toBeLessThan(5);
  });
});
