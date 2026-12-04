import { describe, expect, it } from 'vitest';
import { hasCompleteImageStructure, sniffImageMediaType } from './image-signature.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(8)]);
const GIF = Buffer.from('GIF89a000000');
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WEBP'),
  Buffer.alloc(4),
]);
const BMP = Buffer.concat([Buffer.from('BM'), Buffer.alloc(10)]);

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAAAAAAAAQCEeRdzAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);

describe('sniffImageMediaType', () => {
  it('识别 PNG / JPEG / GIF / WebP 四种上游白名单格式', () => {
    expect(sniffImageMediaType(PNG)).toBe('image/png');
    expect(sniffImageMediaType(JPEG)).toBe('image/jpeg');
    expect(sniffImageMediaType(GIF)).toBe('image/gif');
    expect(sniffImageMediaType(WEBP)).toBe('image/webp');
  });

  it('把 BMP 也识别出来，供调用方给出「不支持」的可读错误', () => {
    expect(sniffImageMediaType(BMP)).toBe('image/bmp');
  });

  it('长度不足 12 字节或魔数未知时返回 undefined', () => {
    expect(sniffImageMediaType(Buffer.from([0x89, 0x50, 0x4e]))).toBeUndefined();
    expect(sniffImageMediaType(Buffer.alloc(16))).toBeUndefined();
    expect(sniffImageMediaType(Buffer.alloc(0))).toBeUndefined();
  });
});

describe('hasCompleteImageStructure', () => {
  it('验证 PNG chunk CRC 和 IEND，并拒绝截断或损坏 chunk', () => {
    expect(hasCompleteImageStructure(VALID_PNG, 'image/png')).toBe(true);
    expect(hasCompleteImageStructure(VALID_PNG.subarray(0, -1), 'image/png')).toBe(false);
    const damaged = Buffer.from(VALID_PNG);
    // `noUncheckedIndexedAccess` 下索引读取是 `number | undefined`，不能直接 `^=`。
    // 先钉住偏移有效，再用 `writeUInt8` 落回——不用 `as any` / `@ts-ignore`，
    // 也不必让整条测试为一行类型守卫让路。
    const crcByteOffset = damaged.length - 5;
    expect(crcByteOffset).toBeGreaterThanOrEqual(0);
    damaged.writeUInt8((damaged[crcByteOffset] ?? 0) ^ 0x01, crcByteOffset);
    expect(hasCompleteImageStructure(damaged, 'image/png')).toBe(false);
  });

  it('验证 JPEG 顶层 EOI，忽略长度字段包围的内嵌字节', () => {
    const jpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe1, 0x00, 0x06, 0xff, 0xd9, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0x12,
      0xff, 0x00, 0xd9, 0xff, 0xd9,
    ]);
    expect(hasCompleteImageStructure(jpeg, 'image/jpeg')).toBe(true);
    expect(hasCompleteImageStructure(jpeg.subarray(0, -2), 'image/jpeg')).toBe(false);
  });

  it('检查 WebP RIFF 声明长度覆盖完整载荷', () => {
    const webp = Buffer.from('RIFF\x04\x00\x00\x00WEBPVP8 ', 'binary');
    expect(hasCompleteImageStructure(webp, 'image/webp')).toBe(true);
    const truncated = Buffer.from(webp);
    truncated.writeUInt32LE(20, 4);
    expect(hasCompleteImageStructure(truncated, 'image/webp')).toBe(false);
  });
});
