import { describe, expect, it } from 'vitest';
import {
  STUDIO_QUALITY,
  buildStudioPassInfos,
  createDefaultStudioParams,
  getStudioPassStates,
  normalizeStudioParam,
  parseStudioQuery,
} from './params.js';
import type { StudioParams } from './types.js';

describe('normalizeStudioParam', () => {
  it('数值参数按范围钳制，非法值返回 undefined', () => {
    expect(normalizeStudioParam('exposure', 99)).toBe(1.8);
    expect(normalizeStudioParam('exposure', 0.1)).toBe(0.5);
    expect(normalizeStudioParam('bloomIntensity', '0.5')).toBe(0.5);
    expect(normalizeStudioParam('exposure', 'abc')).toBeUndefined();
    expect(normalizeStudioParam('unknown', 1)).toBeUndefined();
  });

  it('布尔参数接受 bool / 0-1 / 常见字符串', () => {
    expect(normalizeStudioParam('bloom', false)).toBe(false);
    expect(normalizeStudioParam('bloom', 0)).toBe(false);
    expect(normalizeStudioParam('fxaa', 'off')).toBe(false);
    expect(normalizeStudioParam('fxaa', 'yes')).toBe(true);
    expect(normalizeStudioParam('fxaa', 'maybe')).toBeUndefined();
  });

  it('quality 只接受已知档位', () => {
    expect(normalizeStudioParam('quality', 'high')).toBe('high');
    expect(normalizeStudioParam('quality', 'ultra')).toBeUndefined();
  });
});

describe('parseStudioQuery', () => {
  it('解析参数覆盖与 ?hdr=0 强制 SDR', () => {
    const parsed = parseStudioQuery('?quality=high&fxaa=0&exposure=1.1&hdr=0&tab=fbo');
    expect(parsed.partial).toEqual({ quality: 'high', fxaa: false, exposure: 1.1 });
    expect(parsed.forceSdr).toBe(true);
    expect(parsed.panelsHidden).toBe(false);
    expect(parsed.initialTab).toBe('fbo');
    expect(parsed.techOpen).toBe(false);
    expect(parsed.selected).toBeNull();
  });

  it('解析 ?panels=0 隐藏面板与初始 tab，非法 tab 回退 null', () => {
    expect(parseStudioQuery('?panels=0&tab=perf')).toMatchObject({
      panelsHidden: true,
      initialTab: 'perf',
    });
    expect(parseStudioQuery('?panels=false')).toMatchObject({ panelsHidden: true });
    expect(parseStudioQuery('?tab=unknown')).toMatchObject({ initialTab: null });
  });

  it('解析 ?tech=1 与 ?selected=', () => {
    expect(parseStudioQuery('?tech=1&selected=agent-lead')).toMatchObject({
      techOpen: true,
      selected: 'agent-lead',
    });
    expect(parseStudioQuery('?selected=none')).toMatchObject({ selected: 'none' });
    expect(parseStudioQuery('?selected=')).toMatchObject({ selected: null });
  });

  it('解析 ?debug=1 开启调试模式；合法 ?tab= 隐式开启调试模式', () => {
    expect(parseStudioQuery('?debug=1').debug).toBe(true);
    expect(parseStudioQuery('?debug=0').debug).toBe(false);
    expect(parseStudioQuery('?tab=fbo').debug).toBe(true);
    expect(parseStudioQuery('?tab=unknown').debug).toBe(false);
    expect(parseStudioQuery('').debug).toBe(false);
  });

  it('忽略非法值与未知键', () => {
    const parsed = parseStudioQuery('?quality=ultra&exposure=nope&autoOrbit=0');
    expect(parsed.partial).toEqual({ autoOrbit: false });
    expect(parsed.forceSdr).toBe(false);
    expect(parsed.panelsHidden).toBe(false);
    expect(parsed.initialTab).toBeNull();
    expect(parsed.techOpen).toBe(false);
    expect(parsed.selected).toBeNull();
  });
});

describe('FBO pass 状态', () => {
  const params: StudioParams = createDefaultStudioParams();

  it('默认均衡档 9 个 Pass 全部运行', () => {
    const states = getStudioPassStates(params, false);
    expect(states).toHaveLength(9);
    expect(states.every((s) => s.active)).toBe(true);
  });

  it('对比原图时旁路 Bloom / FXAA，Composite 切 RAW', () => {
    const states = new Map(getStudioPassStates(params, true).map((s) => [s.id, s]));
    expect(states.get('bright')?.active).toBe(false);
    expect(states.get('bright')?.tag).toBe('旁路');
    expect(states.get('fxaa')?.tag).toBe('旁路');
    expect(states.get('composite')?.tag).toBe('RAW');
  });

  it('性能档只保留 1/2 级 Bloom，关闭 Bloom 时全部跳过', () => {
    const perf = getStudioPassStates({ ...params, quality: 'performance' }, false);
    const byId = new Map(perf.map((s) => [s.id, s]));
    expect(byId.get('bright')?.active).toBe(true);
    expect(byId.get('down1')?.active).toBe(false);
    expect(byId.get('down1')?.tag).toBe('低档跳过');

    const off = getStudioPassStates({ ...params, bloom: false }, false);
    expect(off.find((s) => s.id === 'bright')?.tag).toBe('跳过');
    expect(off.find((s) => s.id === 'fxaa')?.active).toBe(true);
  });

  it('buildStudioPassInfos 输出带分辨率与格式的 9 条信息', () => {
    const infos = buildStudioPassInfos(
      params,
      false,
      { full: '1440×900', half: '720×450', quarter: '360×225' },
      'RGBA16F',
    );
    expect(infos).toHaveLength(9);
    expect(infos.map((i) => i.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(infos[0]?.targetAndFormat).toContain('1440×900');
    expect(infos[1]?.targetAndFormat).toContain('720×450');
    expect(infos[4]?.targetAndFormat).toContain('360×225');
    expect(infos[7]?.targetAndFormat).toContain('RGBA8');
    expect(STUDIO_QUALITY.balanced.bloomLevels).toBe(2);
  });
});
