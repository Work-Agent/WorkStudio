/**
 * 图像字节：按魔数认格式、按头部读尺寸。
 *
 * 传输层与工具面共用同一份判定：Content-Type 会撒谎，HTML 错误页被当成 jpg
 * 存下去是最坏情况，所以这里只认字节本身。
 *
 * 不引 electron / canvas：只解析 png / jpeg / gif / webp / bmp 的头部，
 * 保持纯函数，框架外也能直接测。
 */

export type ImageMime =
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'image/bmp';

export interface ImageSize {
  width: number;
  height: number;
}

/** 单张图上限：与 pptx 插件的取图上限保持一致。 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function u16le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function u24le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) |
    ((bytes[offset + 1] ?? 0) << 8) |
    ((bytes[offset + 2] ?? 0) << 16)
  );
}

function i32le(bytes: Uint8Array, offset: number): number {
  const value = u24le(bytes, offset) | ((bytes[offset + 3] ?? 0) << 24);
  return value >> 0;
}

/** 只认字节：扩展名与 Content-Type 都不可信。 */
export function imageMimeOf(bytes: Uint8Array): ImageMime | null {
  if (bytes.length >= 8 && u32be(bytes, 0) === 0x89504e47) return 'image/png';
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return 'image/jpeg';
  if (bytes.length >= 6 && ascii(bytes, 0, 4) === 'GIF8') return 'image/gif';
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === 'RIFF' &&
    ascii(bytes, 8, 4) === 'WEBP'
  )
    return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d)
    return 'image/bmp';
  return null;
}

/** 头部尺寸；认不出返回 null（调用方按「未知尺寸」处理，不要据此丢图）。 */
export function imageSizeOf(bytes: Uint8Array): ImageSize | null {
  const mime = imageMimeOf(bytes);
  switch (mime) {
    case 'image/png': {
      // 8 字节签名 + 4 长度 + 4 'IHDR' + width(4) + height(4)
      if (bytes.length < 24 || ascii(bytes, 12, 4) !== 'IHDR') return null;
      return { width: u32be(bytes, 16), height: u32be(bytes, 20) };
    }
    case 'image/gif': {
      if (bytes.length < 10) return null;
      return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
    }
    case 'image/bmp': {
      if (bytes.length < 26) return null;
      return { width: i32le(bytes, 18), height: Math.abs(i32le(bytes, 22)) };
    }
    case 'image/jpeg':
      return jpegSizeOf(bytes);
    case 'image/webp':
      return webpSizeOf(bytes);
    default:
      return null;
  }
}

function jpegSizeOf(bytes: Uint8Array): ImageSize | null {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1] ?? 0;
    // SOF0..SOF15，跳过 DHT(C4) / JPG(C8) / DAC(CC)
    const isSof =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    const length = u16be(bytes, offset + 2);
    if (isSof) {
      return {
        height: u16be(bytes, offset + 5),
        width: u16be(bytes, offset + 7),
      };
    }
    if (length < 2) return null;
    offset += 2 + length;
  }
  return null;
}

function webpSizeOf(bytes: Uint8Array): ImageSize | null {
  const chunk = ascii(bytes, 12, 4);
  if (chunk === 'VP8X' && bytes.length >= 30) {
    return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    if (!(bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a))
      return null;
    return {
      width: u16le(bytes, 26) & 0x3fff,
      height: u16le(bytes, 28) & 0x3fff,
    };
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits =
      (bytes[21] ?? 0) |
      ((bytes[22] ?? 0) << 8) |
      ((bytes[23] ?? 0) << 16) |
      ((bytes[24] ?? 0) << 24);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  return null;
}
