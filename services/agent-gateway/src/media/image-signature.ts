/**
 * 图片魔数（文件头）嗅探 —— 纯函数，无副作用。
 *
 * 从 `channels/weixin-media.ts` 抽出，因为 `tools/look-at-tools.ts` 也需要它：
 * `look_at` 的 `image_data` 允许「裸 base64」，而裸 base64 没有任何文件名 /
 * content-type 可推断 MIME，只能按魔数判定。否则会推成
 * `application/octet-stream`，被上游多模态协议（只认 png/jpeg/gif/webp）拒绝。
 *
 * `image/bmp` 也在覆盖范围内：调用方据此给出「不支持 BMP」的可读错误，
 * 而不是让它静默落到兜底分支再抛难懂的异常。
 */
export function sniffImageMediaType(buffer: Buffer): string | undefined {
  if (buffer.length < 12) return undefined;
  if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 4).toString('ascii').startsWith('GIF8')) return 'image/gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
  return undefined;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function hasCompleteImageStructure(buffer: Buffer, mediaType: string): boolean {
  switch (mediaType) {
    case 'image/jpeg':
      return jpegReachesEoi(buffer);
    case 'image/png':
      return pngHasValidChunks(buffer);
    case 'image/webp':
      return webpRiffIsComplete(buffer);
    case 'image/gif':
      return true;
    default:
      return false;
  }
}

function jpegReachesEoi(bytes: Buffer): boolean {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let index = 2;
  while (index < bytes.length) {
    while (index < bytes.length && bytes[index] !== 0xff) index += 1;
    while (index < bytes.length && bytes[index] === 0xff) index += 1;
    if (index >= bytes.length) return false;
    const marker = bytes[index++]!;
    if (marker === 0x00) continue;
    if (marker === 0xd9) return true;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (index + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(index);
    if (length < 2 || index + length > bytes.length) return false;
    index += length;
    if (marker !== 0xda) continue;

    while (index < bytes.length) {
      while (index < bytes.length && bytes[index] !== 0xff) index += 1;
      if (index + 1 >= bytes.length) return false;
      const next = bytes[index + 1]!;
      if (next === 0x00 || next === 0xff || (next >= 0xd0 && next <= 0xd7)) {
        index += 2;
        continue;
      }
      break;
    }
  }
  return false;
}

function pngHasValidChunks(bytes: Buffer): boolean {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    return false;
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= bytes.length) {
    const dataLength = bytes.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = offset + 8;
    const crcOffset = dataStart + dataLength;
    const chunkEnd = crcOffset + 4;
    if (!Number.isSafeInteger(chunkEnd) || chunkEnd > bytes.length) return false;
    if (bytes.toString('ascii', typeStart, dataStart) === 'IEND' && dataLength !== 0) return false;
    const expectedCrc = bytes.readUInt32BE(crcOffset);
    if (crc32(bytes, typeStart, crcOffset) !== expectedCrc) return false;
    if (bytes.toString('ascii', typeStart, dataStart) === 'IEND') return dataLength === 0;
    offset = chunkEnd;
  }
  return false;
}

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return crc >>> 0;
});

function crc32(bytes: Buffer, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function webpRiffIsComplete(bytes: Buffer): boolean {
  if (
    bytes.length < 12 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return false;
  }
  return bytes.readUInt32LE(4) + 8 <= bytes.length;
}
