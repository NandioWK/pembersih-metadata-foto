import { CorruptedImageError, UnsupportedFormatError } from './errors.ts';
import { parseExifTiff } from './exif-tiff.ts';
import { detectImageFormat, toUint8Array } from './format.ts';
import type {
  CleanOptions,
  CleanResult,
  GpsCoordinates,
  ImageDimensions,
  InspectionResult,
  MetadataEntry,
} from './types.ts';
import { decodeUtf8Bytes } from './utf-decode.ts';

interface PngChunk {
  readonly type: string;
  readonly startOffset: number;
  readonly dataOffset: number;
  readonly length: number;
  readonly endOffset: number;
}

interface WebpChunk {
  readonly fourCC: string;
  readonly startOffset: number;
  readonly dataOffset: number;
  readonly length: number;
  readonly nextOffset: number;
}

const REMOVABLE_PNG_CHUNKS = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);
const REMOVABLE_WEBP_CHUNKS = new Set(['EXIF', 'XMP ']);

function readAscii4(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  );
}

function scanPngChunks(bytes: Uint8Array): {
  chunks: PngChunk[];
  dimensions: ImageDimensions;
} {
  if (bytes.byteLength < 33) {
    throw new CorruptedImageError(
      'File PNG terlalu pendek atau terpotong sebelum header IHDR selesai.',
      `PNG byteLength=${bytes.byteLength}`
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: PngChunk[] = [];
  let offset = 8;
  let dimensions: ImageDimensions | null = null;
  let sawIdatOrFdat = false;
  let sawIend = false;

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      throw new CorruptedImageError(
        'File PNG terpotong pada pembungkus chunk biner.',
        `Truncated PNG chunk header at offset=${offset}`
      );
    }

    const length = view.getUint32(offset, false);
    const type = readAscii4(bytes, offset + 4);
    const dataOffset = offset + 8;
    const endOffset = offset + 12 + length;

    if (length > 0x7fffffff || endOffset > bytes.byteLength) {
      throw new CorruptedImageError(
        `Chunk PNG "${type}" memiliki deklarasi ukuran (${length} byte) yang melampaui panjang file.`,
        `endOffset=${endOffset}, byteLength=${bytes.byteLength}`
      );
    }

    if (chunks.length === 0) {
      if (type !== 'IHDR' || length !== 13) {
        throw new CorruptedImageError(
          'Struktur PNG tidak valid (chunk pertama harus IHDR 13 byte).',
          `First chunk="${type}", length=${length}`
        );
      }
      const width = view.getUint32(dataOffset, false);
      const height = view.getUint32(dataOffset + 4, false);
      if (width === 0 || height === 0) {
        throw new CorruptedImageError(
          'Dimensi gambar pada header PNG IHDR bernilai 0 piksel.',
          `width=${width}, height=${height}`
        );
      }
      dimensions = { width, height };
    }

    if (type === 'IDAT') {
      sawIdatOrFdat = true;
    }

    chunks.push({
      type,
      startOffset: offset,
      dataOffset,
      length,
      endOffset,
    });

    offset = endOffset;

    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }

  if (!sawIend || !sawIdatOrFdat || dimensions === null) {
    throw new CorruptedImageError(
      'File PNG tidak lengkap (data piksel IDAT atau penutup IEND hilang).',
      `sawIend=${sawIend}, sawIdat=${sawIdatOrFdat}`
    );
  }

  return { chunks, dimensions };
}

function decodeLatin1Clean(bytes: Uint8Array): string {
  const chars: string[] = [];
  const limit = Math.min(bytes.byteLength, 160);
  for (let i = 0; i < limit; i++) {
    const c = bytes[i];
    if (c >= 0x20 && c !== 0x7f) {
      chars.push(String.fromCharCode(c));
    }
  }
  const text = chars.join('').trim();
  return bytes.byteLength > 160 ? `${text}…` : text;
}

function parsePngTextChunk(
  type: 'tEXt' | 'zTXt' | 'iTXt',
  payload: Uint8Array,
  index: number
): { entry: MetadataEntry; container: string } {
  let zeroPos = -1;
  const maxKeyScan = Math.min(payload.byteLength, 80);
  for (let i = 0; i < maxKeyScan; i++) {
    if (payload[i] === 0x00) {
      zeroPos = i;
      break;
    }
  }

  const keyword =
    zeroPos > 0 ? decodeLatin1Clean(payload.subarray(0, zeroPos)) : `Atribut ${type}`;

  if (keyword === 'XML:com.adobe.xmp') {
    return {
      container: 'Adobe XMP',
      entry: {
        id: `png-xmp-${index}`,
        category: 'other',
        label: 'Paket Metadata Adobe XMP (PNG iTXt)',
        value: `${payload.byteLength} byte dokumen XML/RDF`,
        tagHex: type,
        sensitive: true,
      },
    };
  }

  let valuePreview = `${payload.byteLength} byte teks metadata`;
  if (type === 'tEXt' && zeroPos >= 0 && zeroPos + 1 < payload.byteLength) {
    const textVal = decodeLatin1Clean(payload.subarray(zeroPos + 1));
    if (textVal) valuePreview = textVal;
  } else if (type === 'zTXt' && zeroPos >= 0) {
    const compLen = Math.max(0, payload.byteLength - (zeroPos + 2));
    valuePreview = `${compLen} byte teks terkompresi zlib`;
  } else if (type === 'iTXt' && zeroPos >= 0 && zeroPos + 3 <= payload.byteLength) {
    const compFlag = payload[zeroPos + 1];
    if (compFlag === 0) {
      // Find two subsequent null terminators (languageTag\0translatedKeyword\0text)
      let pos = zeroPos + 3;
      let nullsFound = 0;
      while (pos < payload.byteLength && nullsFound < 2) {
        if (payload[pos] === 0x00) nullsFound++;
        pos++;
      }
      if (nullsFound === 2 && pos < payload.byteLength) {
        const utf8Val = decodeUtf8Bytes(payload.subarray(pos))
          .replace(/[\x00-\x1F\x7F]/g, '')
          .trim();
        if (utf8Val) {
          valuePreview = utf8Val.length > 140 ? `${utf8Val.slice(0, 140)}…` : utf8Val;
        }
      }
    } else {
      valuePreview = `${payload.byteLength - zeroPos} byte teks internasional terkompresi`;
    }
  }

  const lowerKey = keyword.toLowerCase();
  if (lowerKey.includes('software') || lowerKey.includes('device') || lowerKey === 'source') {
    return {
      container: `PNG ${type}`,
      entry: {
        id: `png-${type}-${index}`,
        category: 'device',
        label: `${keyword} (PNG ${type})`,
        value: valuePreview,
        tagHex: type,
      },
    };
  }

  if (lowerKey.includes('time') || lowerKey.includes('date')) {
    return {
      container: `PNG ${type}`,
      entry: {
        id: `png-${type}-${index}`,
        category: 'datetime',
        label: `${keyword} (PNG ${type})`,
        value: valuePreview,
        tagHex: type,
        sensitive: true,
      },
    };
  }

  return {
    container: `PNG ${type}`,
    entry: {
      id: `png-${type}-${index}`,
      category: 'other',
      label: `Teks PNG (${keyword})`,
      value: valuePreview,
      tagHex: type,
      sensitive: lowerKey.includes('author') || lowerKey.includes('comment'),
    },
  };
}

export function inspectPng(input: ArrayBuffer | Uint8Array): InspectionResult {
  const bytes = toUint8Array(input);
  const det = detectImageFormat(bytes);
  if (det.format !== 'png') {
    throw new UnsupportedFormatError('Buffer bukan format PNG.');
  }

  const { chunks, dimensions } = scanPngChunks(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const gps: MetadataEntry[] = [];
  const device: MetadataEntry[] = [];
  const datetime: MetadataEntry[] = [];
  const other: MetadataEntry[] = [];
  const detectedContainers: string[] = [];

  let gpsCoordinates: GpsCoordinates | null = null;
  let exifOrientation: number | null = null;
  let hasIccProfile = false;
  let textChunkIdx = 0;

  const addContainer = (label: string): void => {
    if (!detectedContainers.includes(label)) {
      detectedContainers.push(label);
    }
  };

  for (const chunk of chunks) {
    const payload = bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.length);

    if (chunk.type === 'iCCP') {
      hasIccProfile = true;
      continue;
    }

    if (chunk.type === 'eXIf') {
      const exif = parseExifTiff(payload);
      addContainer(`PNG eXIf (${exif.endianness})`);
      if (exif.gps.length > 0) addContainer('GPS IFD');
      gps.push(...exif.gps);
      device.push(...exif.device);
      datetime.push(...exif.datetime);
      other.push(...exif.other);
      if (exif.gpsCoordinates !== null && gpsCoordinates === null) {
        gpsCoordinates = exif.gpsCoordinates;
      }
      if (exif.orientation !== null && exifOrientation === null) {
        exifOrientation = exif.orientation;
      }
      continue;
    }

    if (chunk.type === 'tEXt' || chunk.type === 'zTXt' || chunk.type === 'iTXt') {
      textChunkIdx++;
      const { entry, container } = parsePngTextChunk(chunk.type, payload, textChunkIdx);
      addContainer(container);
      if (entry.category === 'device') device.push(entry);
      else if (entry.category === 'datetime') datetime.push(entry);
      else other.push(entry);
      continue;
    }

    if (chunk.type === 'tIME' && chunk.length === 7) {
      addContainer('PNG tIME');
      const year = view.getUint16(chunk.dataOffset, false);
      const month = String(bytes[chunk.dataOffset + 2]).padStart(2, '0');
      const day = String(bytes[chunk.dataOffset + 3]).padStart(2, '0');
      const hour = String(bytes[chunk.dataOffset + 4]).padStart(2, '0');
      const minute = String(bytes[chunk.dataOffset + 5]).padStart(2, '0');
      const second = String(bytes[chunk.dataOffset + 6]).padStart(2, '0');
      datetime.push({
        id: `png-time-${chunk.startOffset}`,
        category: 'datetime',
        label: 'Waktu Modifikasi Terakhir (PNG tIME)',
        value: `${year}-${month}-${day} ${hour}:${minute}:${second} UTC`,
        tagHex: 'tIME',
      });
    }
  }

  const totalFields = gps.length + device.length + datetime.length + other.length;

  return {
    format: 'png',
    mimeType: 'image/png',
    magicSignature: det.magicSignature,
    byteLength: bytes.byteLength,
    dimensions,
    hasMetadata: totalFields > 0,
    totalFields,
    hasGps: gpsCoordinates !== null || gps.length > 0,
    gpsCoordinates,
    categories: {
      gps,
      device,
      datetime,
      other,
    },
    exifOrientation,
    hasIccProfile,
    detectedContainers,
  };
}

function scanWebpChunks(bytes: Uint8Array): {
  chunks: WebpChunk[];
  dimensions: ImageDimensions | null;
} {
  if (bytes.byteLength < 20) {
    throw new CorruptedImageError(
      'File WebP terlalu pendek atau terpotong setelah header RIFF.',
      `WebP byteLength=${bytes.byteLength}`
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  const riffEnd = 8 + riffSize;

  if (riffSize < 12 || riffEnd > bytes.byteLength) {
    throw new CorruptedImageError(
      'Ukuran kontainer RIFF pada file WebP rusak atau melebihi panjang buffer.',
      `riffSize=${riffSize}, byteLength=${bytes.byteLength}`
    );
  }

  const chunks: WebpChunk[] = [];
  let offset = 12;
  let dimensions: ImageDimensions | null = null;
  let hasImageBitstream = false;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      throw new CorruptedImageError(
        'File WebP terpotong pada header sub-chunk RIFF.',
        `Truncated WebP subchunk at offset=${offset}`
      );
    }

    const fourCC = readAscii4(bytes, offset);
    const length = view.getUint32(offset + 4, true);
    const dataOffset = offset + 8;

    if (length > 0x7fffffff || dataOffset + length > riffEnd) {
      throw new CorruptedImageError(
        `Sub-chunk WebP "${fourCC}" melampaui batas ukuran kontainer RIFF.`,
        `length=${length}, riffEnd=${riffEnd}`
      );
    }

    const padded = length + (length & 1);
    const nextOffset = Math.min(riffEnd, dataOffset + padded);

    if (fourCC === 'VP8X' && length === 10 && dimensions === null) {
      const width =
        1 +
        (bytes[dataOffset + 4] |
          (bytes[dataOffset + 5] << 8) |
          (bytes[dataOffset + 6] << 16));
      const height =
        1 +
        (bytes[dataOffset + 7] |
          (bytes[dataOffset + 8] << 8) |
          (bytes[dataOffset + 9] << 16));
      dimensions = { width, height };
    } else if (fourCC === 'VP8 ') {
      hasImageBitstream = true;
      if (
        dimensions === null &&
        length >= 10 &&
        bytes[dataOffset + 3] === 0x9d &&
        bytes[dataOffset + 4] === 0x01 &&
        bytes[dataOffset + 5] === 0x2a
      ) {
        const width = (bytes[dataOffset + 6] | (bytes[dataOffset + 7] << 8)) & 0x3fff;
        const height = (bytes[dataOffset + 8] | (bytes[dataOffset + 9] << 8)) & 0x3fff;
        if (width > 0 && height > 0) {
          dimensions = { width, height };
        }
      }
    } else if (fourCC === 'VP8L') {
      hasImageBitstream = true;
      if (dimensions === null && length >= 5 && bytes[dataOffset] === 0x2f) {
        const bits = view.getUint32(dataOffset + 1, true);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >>> 14) & 0x3fff) + 1;
        dimensions = { width, height };
      }
    } else if (fourCC === 'ANMF' || fourCC === 'ANIM') {
      hasImageBitstream = true;
    }

    chunks.push({
      fourCC,
      startOffset: offset,
      dataOffset,
      length,
      nextOffset,
    });

    offset = nextOffset;
  }

  if (!hasImageBitstream) {
    throw new CorruptedImageError(
      'File WebP rusak (tidak memiliki chunk stream piksel VP8/VP8L).',
      'No VP8/VP8L/ANMF chunk found'
    );
  }

  return { chunks, dimensions };
}

export function inspectWebp(input: ArrayBuffer | Uint8Array): InspectionResult {
  const bytes = toUint8Array(input);
  const det = detectImageFormat(bytes);
  if (det.format !== 'webp') {
    throw new UnsupportedFormatError('Buffer bukan format WebP.');
  }

  const { chunks, dimensions } = scanWebpChunks(bytes);

  const gps: MetadataEntry[] = [];
  const device: MetadataEntry[] = [];
  const datetime: MetadataEntry[] = [];
  const other: MetadataEntry[] = [];
  const detectedContainers: string[] = [];

  let gpsCoordinates: GpsCoordinates | null = null;
  let exifOrientation: number | null = null;
  let hasIccProfile = false;

  const addContainer = (label: string): void => {
    if (!detectedContainers.includes(label)) {
      detectedContainers.push(label);
    }
  };

  for (const chunk of chunks) {
    const payload = bytes.subarray(chunk.dataOffset, chunk.dataOffset + chunk.length);

    if (chunk.fourCC === 'ICCP') {
      hasIccProfile = true;
      continue;
    }

    if (chunk.fourCC === 'EXIF') {
      const exif = parseExifTiff(payload);
      addContainer(`WebP EXIF (${exif.endianness})`);
      if (exif.gps.length > 0) addContainer('GPS IFD');
      gps.push(...exif.gps);
      device.push(...exif.device);
      datetime.push(...exif.datetime);
      other.push(...exif.other);
      if (exif.gpsCoordinates !== null && gpsCoordinates === null) {
        gpsCoordinates = exif.gpsCoordinates;
      }
      if (exif.orientation !== null && exifOrientation === null) {
        exifOrientation = exif.orientation;
      }
      continue;
    }

    if (chunk.fourCC === 'XMP ') {
      addContainer('WebP XMP');
      other.push({
        id: `webp-xmp-${chunk.startOffset}`,
        category: 'other',
        label: 'Paket Metadata Adobe XMP (WebP)',
        value: `${chunk.length} byte dokumen XML/RDF`,
        tagHex: 'XMP ',
        sensitive: true,
      });
    }
  }

  const totalFields = gps.length + device.length + datetime.length + other.length;

  return {
    format: 'webp',
    mimeType: 'image/webp',
    magicSignature: det.magicSignature,
    byteLength: bytes.byteLength,
    dimensions,
    hasMetadata: totalFields > 0,
    totalFields,
    hasGps: gpsCoordinates !== null || gps.length > 0,
    gpsCoordinates,
    categories: {
      gps,
      device,
      datetime,
      other,
    },
    exifOrientation,
    hasIccProfile,
    detectedContainers,
  };
}

/**
 * Membersihkan metadata PNG dengan memotong chunk ancillary metadata (eXIf, tEXt, zTXt, iTXt, tIME)
 * secara lossless di level byte, atau melalui fallback re-encode khusus non-JPEG bila disediakan.
 */
export async function cleanPng(
  input: ArrayBuffer | Uint8Array,
  options?: CleanOptions
): Promise<CleanResult> {
  const bytes = toUint8Array(input);
  const { chunks } = scanPngChunks(bytes);

  const keptSlices: Uint8Array[] = [bytes.subarray(0, 8)];
  let removedSegmentsCount = 0;

  for (const chunk of chunks) {
    if (REMOVABLE_PNG_CHUNKS.has(chunk.type)) {
      removedSegmentsCount++;
      continue;
    }
    keptSlices.push(bytes.subarray(chunk.startOffset, chunk.endOffset));
  }

  let totalLength = 0;
  for (const s of keptSlices) totalLength += s.byteLength;

  let cleanedBytes: Uint8Array = new Uint8Array(totalLength);
  let pos = 0;
  for (const s of keptSlices) {
    cleanedBytes.set(s, pos);
    pos += s.byteLength;
  }

  let afterInspection = inspectPng(cleanedBytes);

  if (afterInspection.hasMetadata && options?.nonJpegCanvasFallback) {
    cleanedBytes = await options.nonJpegCanvasFallback(bytes, 'image/png');
    afterInspection = inspectPng(cleanedBytes);
  }

  return {
    format: 'png',
    mimeType: 'image/png',
    cleanedBytes,
    originalByteLength: bytes.byteLength,
    cleanedByteLength: cleanedBytes.byteLength,
    removedBytes: bytes.byteLength - cleanedBytes.byteLength,
    removedSegmentsCount,
    preservedOrientation: null,
    afterInspection,
  };
}

/**
 * Membersihkan metadata RIFF WebP dengan memotong sub-chunk EXIF dan XMP,
 * membersihkan bit flag EXIF/XMP pada header VP8X, serta memperbarui ukuran kontainer RIFF.
 */
export async function cleanWebp(
  input: ArrayBuffer | Uint8Array,
  options?: CleanOptions
): Promise<CleanResult> {
  const bytes = toUint8Array(input);
  const { chunks } = scanWebpChunks(bytes);

  const subchunkSlices: Uint8Array[] = [];
  let removedSegmentsCount = 0;

  for (const chunk of chunks) {
    if (REMOVABLE_WEBP_CHUNKS.has(chunk.fourCC)) {
      removedSegmentsCount++;
      continue;
    }

    if (chunk.fourCC === 'VP8X' && chunk.length === 10) {
      // Clone 18-byte VP8X chunk and clear EXIF (0x08) & XMP (0x04) feature bits
      const vp8xCopy = new Uint8Array(18);
      vp8xCopy.set(bytes.subarray(chunk.startOffset, chunk.startOffset + 18));
      vp8xCopy[8] = vp8xCopy[8] & ~(0x08 | 0x04);
      subchunkSlices.push(vp8xCopy);
      continue;
    }

    const paddedLen = chunk.length + (chunk.length & 1);
    const rawAvailable = chunk.nextOffset - chunk.startOffset;
    if (rawAvailable === 8 + paddedLen) {
      subchunkSlices.push(bytes.subarray(chunk.startOffset, chunk.nextOffset));
    } else {
      // Ensure RIFF word alignment padding byte (0x00) for odd-sized chunk
      const aligned = new Uint8Array(8 + paddedLen);
      aligned.set(bytes.subarray(chunk.startOffset, chunk.dataOffset + chunk.length));
      subchunkSlices.push(aligned);
    }
  }

  let subchunksByteLength = 0;
  for (const s of subchunkSlices) subchunksByteLength += s.byteLength;

  const totalLength = 12 + subchunksByteLength;
  let cleanedBytes: Uint8Array = new Uint8Array(totalLength);
  // Copy "RIFF" + size + "WEBP"
  cleanedBytes.set(bytes.subarray(0, 12), 0);
  const headerView = new DataView(
    cleanedBytes.buffer,
    cleanedBytes.byteOffset,
    cleanedBytes.byteLength
  );
  headerView.setUint32(4, totalLength - 8, true);

  let writePos = 12;
  for (const s of subchunkSlices) {
    cleanedBytes.set(s, writePos);
    writePos += s.byteLength;
  }

  let afterInspection = inspectWebp(cleanedBytes);

  if (afterInspection.hasMetadata && options?.nonJpegCanvasFallback) {
    cleanedBytes = await options.nonJpegCanvasFallback(bytes, 'image/webp');
    afterInspection = inspectWebp(cleanedBytes);
  }

  return {
    format: 'webp',
    mimeType: 'image/webp',
    cleanedBytes,
    originalByteLength: bytes.byteLength,
    cleanedByteLength: cleanedBytes.byteLength,
    removedBytes: bytes.byteLength - cleanedBytes.byteLength,
    removedSegmentsCount,
    preservedOrientation: null,
    afterInspection,
  };
}
