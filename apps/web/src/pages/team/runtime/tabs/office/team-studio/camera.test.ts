import { describe, expect, it } from 'vitest';
import { FOV_Y, StudioCamera } from './camera.js';

describe('StudioCamera · 宽高比自适应 FOV', () => {
  it('基准宽屏保持 36°，变窄（如停靠对话面板后）时放大纵向 FOV 以保持水平视野', () => {
    const wide = new StudioCamera();
    wide.aspect = 1.6;
    wide.update(0, false);
    expect(wide.currentFovY).toBeCloseTo(FOV_Y, 6);

    const narrow = new StudioCamera();
    narrow.aspect = 1.16;
    narrow.update(0, false);
    expect(narrow.currentFovY).toBeGreaterThan(FOV_Y);
    // 水平视野与 16:10 基准一致：tan(fovY/2) * aspect 不变
    expect(Math.tan(narrow.currentFovY / 2) * narrow.aspect).toBeCloseTo(
      Math.tan(FOV_Y / 2) * 1.6,
      5,
    );
  });

  it('极窄视口下 FOV 封顶 58°，避免过度畸变', () => {
    const tiny = new StudioCamera();
    tiny.aspect = 0.5;
    tiny.update(0, false);
    expect(tiny.currentFovY).toBeCloseTo((58 * Math.PI) / 180, 6);
  });
});
