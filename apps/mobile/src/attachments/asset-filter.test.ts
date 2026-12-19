import { describe, expect, it } from 'vitest';
import {
  filterAttachmentAssets,
  formatAttachmentBytes,
  inferAttachmentAssetType,
  type AttachmentAssetFilterInput,
} from './asset-filter';

const ASSETS: Array<AttachmentAssetFilterInput & { id: string }> = [
  { id: 'img', name: 'screen.png', type: 'image' },
  { id: 'doc', name: 'report.pdf', type: 'file' },
  { id: 'src', name: 'retry.ts', type: 'code' },
  { id: 'img2', name: 'logo.webp', type: 'image' },
  { id: 'voice', name: 'voice.m4a', type: 'audio' },
];

describe('filterAttachmentAssets', () => {
  it('全部 Tab 返回所有素材', () => {
    expect(
      filterAttachmentAssets(ASSETS, { search: '', tab: 'all' }).map((item) => item.id),
    ).toEqual(['img', 'doc', 'src', 'img2', 'voice']);
  });

  it('图片 / 文件 / 语音 Tab 按真实类型切分，代码归入文件', () => {
    expect(
      filterAttachmentAssets(ASSETS, { search: '', tab: 'images' }).map((item) => item.id),
    ).toEqual(['img', 'img2']);
    expect(
      filterAttachmentAssets(ASSETS, { search: '', tab: 'files' }).map((item) => item.id),
    ).toEqual(['doc', 'src']);
    expect(
      filterAttachmentAssets(ASSETS, { search: '', tab: 'audio' }).map((item) => item.id),
    ).toEqual(['voice']);
  });

  it('搜索与 Tab 同时生效', () => {
    expect(
      filterAttachmentAssets(ASSETS, { search: ' screen ', tab: 'images' }).map((item) => item.id),
    ).toEqual(['img']);
    expect(
      filterAttachmentAssets(ASSETS, { search: ' IMG', tab: 'images' }).map((item) => item.id),
    ).toEqual([]);
    expect(
      filterAttachmentAssets(ASSETS, { search: 'retry', tab: 'files' }).map((item) => item.id),
    ).toEqual(['src']);
    expect(
      filterAttachmentAssets(ASSETS, { search: 'voice', tab: 'audio' }).map((item) => item.id),
    ).toEqual(['voice']);
  });
});

describe('inferAttachmentAssetType', () => {
  it('按类型 / mimeType / 后缀识别图片、语音与代码', () => {
    expect(inferAttachmentAssetType('file', 'photo.bin', 'image/png')).toBe('image');
    expect(inferAttachmentAssetType('audio', 'clip')).toBe('audio');
    expect(inferAttachmentAssetType('file', 'voice.m4a')).toBe('audio');
    expect(inferAttachmentAssetType('file', 'voice.bin', 'audio/wav')).toBe('audio');
    expect(inferAttachmentAssetType('code', 'script')).toBe('code');
    expect(inferAttachmentAssetType('file', 'module.ts')).toBe('code');
    expect(inferAttachmentAssetType('file', 'brief.pdf')).toBe('file');
    expect(inferAttachmentAssetType('file', 'audio')).toBe('file');
  });
});

describe('formatAttachmentBytes', () => {
  it('格式化大小并兜底非法输入', () => {
    expect(formatAttachmentBytes(512)).toBe('512 B');
    expect(formatAttachmentBytes(1536)).toBe('1.5 KB');
    expect(formatAttachmentBytes(2.5 * 1024 * 1024)).toBe('2.5 MB');
    expect(formatAttachmentBytes(Number.NaN)).toBe('0 B');
  });
});
