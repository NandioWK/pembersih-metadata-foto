import { CorruptedImageError, UnsupportedFormatError } from './errors.ts';
import { hasExifApp1Prefix, parseExifTiff } from './exif-tiff.ts';
import { toUint8Array } from './format.ts';
import type {
  GpsCoordinates,
  ImageDimensions,
  InspectionResult,
  MetadataEntry,
} from './types.ts';
import { decodeUtf8Bytes } from './utf-decode.ts';

export interface JpegSegment {
  readonly marker: number;
  readonly markerStart: number;
  readonly payloadOffset: number;
  readonly payloadLength: number;
  readonly segmentEnd: number;
}

export interface JpegStructure {
  readonly segments: readonly JpegSegment[];
  readonly sosOffset: number;
  readonly sosHeaderEnd: number;
  readonly eoiEndOffset: number;
}

const ASCII_JFIF = [0x4a, 0x46, 0x49, 0x46, 0x00] as const; // "JFIF\0"
const ASCII_JFXX = [0x4a, 0x46, 0x58, 0x58, 0x00] as const; // "JFXX\0"
const ASCII_ICC_PROFILE = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
] as const; // "ICC_PROFILE\0"
const ASCII_ADOBE = [0x41, 0x64, 0x6f, 0x62, 0x65] as const; // "Adobe"
const ASCII_XMP_STD = 'http://ns.adobe.com/xap/1.0/\0';
const ASCII_XMP_EXT = 'http://ns.adobe.com/xmp/extension/\0';
const ASCII_PHOTOSHOP = 'Photoshop 3.0\0';

function startsWithBytes(target: Uint8Array, prefix: readonly number[]): boolean {
  if (target.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (target[i] !== prefix[i]) return false;
  }
  return true;
}

function startsWithAscii(target: Uint8Array, prefix: string): boolean {
  if (target.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (target[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

export function isJfifPayload(payload: Uint8Array): boolean {
  return payload.byteLength >= 14 && startsWithBytes(payload, ASCII_JFIF);
}

export function isCleanJfifPayload(payload: Uint8Array): boolean {
  return (
    payload.byteLength === 14 &&
    startsWithBytes(payload, ASCII_JFIF) &&
    payload[12] === 0 &&
    payload[13] === 0
  );
}

export function isJfxxPayload(payload: Uint8Array): boolean {
  return startsWithBytes(payload, ASCII_JFXX);
}

export function isIccProfilePayload(payload: Uint8Array): boolean {
  return payload.byteLength > 14 && startsWithBytes(payload, ASCII_ICC_PROFILE);
}

export function isStandardAdobeApp14Payload(payload: Uint8Array): boolean {
  return payload.byteLength === 12 && startsWithBytes(payload, ASCII_ADOBE);
}

export function isSofMarker(marker: number): boolean {
  return (
    marker >= 0xc0 &&
    marker <= 0xcf &&
    marker !== 0xc4 && // DHT
    marker !== 0xc8 && // JPG reserved
    marker !== 0xcc // DAC
  );
}

function isStandaloneMarker(marker: number): boolean {
  return marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7);
}

function findValidatedEoiAfterSos(bytes: Uint8Array, sosHeaderEnd: number): number {
  // O(1) fast path for standard JPEGs ending with 0xFF 0xD9 (allowing optional trailing 0x00 padding)
  let tail = bytes.byteLength;
  while (tail > sosHeaderEnd + 2 && bytes[tail - 1] === 0x00) {
    tail--;
  }
  if (tail >= sosHeaderEnd + 2 && bytes[tail - 2] === 0xff && bytes[tail - 1] === 0xd9) {
    return tail;
  }

  // Slow path: scan entropy stream & inter-scan markers (e.g. progressive JPEG or trailing bytes)
  let pos = sosHeaderEnd;
  while (pos < bytes.byteLength) {
    if (bytes[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < bytes.byteLength && bytes[pos] === 0xff) {
      pos++;
    }
    if (pos >= bytes.byteLength) {
      break;
    }
    const marker = bytes[pos];
    pos++;

    // Byte-stuffed 0xFF00 or restart markers RST0..RST7 or TEM inside entropy stream
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }
    if (marker === 0xd9) {
      return pos;
    }

    // Inter-scan segment in progressive JPEG (e.g. DHT, DQT, SOS, DRI, COM, APPn)
    if (pos + 2 > bytes.byteLength) {
      throw new CorruptedImageError(
        'File JPEG terpotong pada segmen lanjutan di dalam stream piksel.',
        `Truncated inter-scan marker 0xFF${marker.toString(16)} at offset=${pos}`
      );
    }
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.byteLength) {
      throw new CorruptedImageError(
        'Panjang segmen lanjutan JPEG tidak valid atau melebihi ukuran file.',
        `Invalid inter-scan segLen=${segLen} at offset=${pos}`
      );
    }
    pos += segLen;
  }

  throw new CorruptedImageError(
    'File JPEG terpotong (marker penutup EOI 0xFFD9 tidak ditemukan di akhir stream piksel).',
    `Missing EOI after sosHeaderEnd=${sosHeaderEnd}, byteLength=${bytes.byteLength}`
  );
}

/**
 * Menelusuri struktur segmen JPEG mulai dari SOI (0xFFD8) hingga berhenti tepat pada SOS (0xFFDA),
 * menangani padding 0xFF beruntun dan standalone marker, serta memvalidasi keberadaan EOI (0xFFD9).
 */
export function scanJpegStructure(input: ArrayBuffer | Uint8Array): JpegStructure {
  const bytes = toUint8Array(input);

  if (bytes.byteLength < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new UnsupportedFormatError(
      'Header byte file bukan JPEG (penanda SOI 0xFFD8 tidak ditemukan).',
      'Missing 0xFFD8 SOI magic bytes'
    );
  }

  if (bytes.byteLength < 4) {
    throw new CorruptedImageError(
      'File JPEG rusak atau terpotong segera setelah header pembuka SOI.',
      `JPEG byteLength=${bytes.byteLength}`
    );
  }

  const segments: JpegSegment[] = [];
  let offset = 2;

  while (offset < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      throw new CorruptedImageError(
        'Struktur segmen JPEG rusak (ditemukan byte liar tanpa penanda 0xFF sebelum stream piksel).',
        `Expected 0xFF at offset=${offset}, got 0x${bytes[offset].toString(16)}`
      );
    }

    const markerStart = offset;
    // Skip consecutive fill 0xFF bytes per ISO/IEC 10918-1 B.1.1.2
    while (offset < bytes.byteLength && bytes[offset] === 0xff) {
      offset++;
    }

    if (offset >= bytes.byteLength) {
      throw new CorruptedImageError(
        'File JPEG terpotong pada byte padding penanda 0xFF.',
        `EOF after 0xFF fill bytes starting at ${markerStart}`
      );
    }

    const marker = bytes[offset];
    offset++;

    if (marker === 0x00) {
      throw new CorruptedImageError(
        'Penanda segmen JPEG tidak valid (0xFF00 ditemukan di luar data piksel SOS).',
        `Illegal 0xFF00 outside scan at offset=${markerStart}`
      );
    }

    if (marker === 0xd9) {
      throw new CorruptedImageError(
        'File JPEG tidak memiliki data gambar (marker penutup EOI ditemukan sebelum SOS).',
        `Premature EOI at offset=${markerStart}`
      );
    }

    if (isStandaloneMarker(marker)) {
      segments.push({
        marker,
        markerStart,
        payloadOffset: offset,
        payloadLength: 0,
        segmentEnd: offset,
      });
      continue;
    }

    if (offset + 2 > bytes.byteLength) {
      throw new CorruptedImageError(
        'File JPEG terpotong sebelum field panjang segmen selesai dibaca.',
        `Truncated length for marker 0xFF${marker.toString(16)} at offset=${offset}`
      );
    }

    const segLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLength < 2) {
      throw new CorruptedImageError(
        `Panjang segmen JPEG 0xFF${marker.toString(16).toUpperCase()} rusak (kurang dari 2 byte).`,
        `segLength=${segLength} at offset=${offset}`
      );
    }

    const payloadOffset = offset + 2;
    const payloadLength = segLength - 2;
    const segmentEnd = offset + segLength;

    if (segmentEnd > bytes.byteLength) {
      throw new CorruptedImageError(
        `Segmen JPEG 0xFF${marker.toString(16).toUpperCase()} terpotong atau memiliki deklarasi panjang (${segLength} byte) di luar batas buffer file.`,
        `segmentEnd=${segmentEnd} exceeds byteLength=${bytes.byteLength}`
      );
    }

    if (marker === 0xda) {
      const eoiEndOffset = findValidatedEoiAfterSos(bytes, segmentEnd);
      return {
        segments,
        sosOffset: markerStart,
        sosHeaderEnd: segmentEnd,
        eoiEndOffset,
      };
    }

    segments.push({
      marker,
      markerStart,
      payloadOffset,
      payloadLength,
      segmentEnd,
    });

    offset = segmentEnd;
  }

  throw new CorruptedImageError(
    'File JPEG terpotong (tidak ditemukan marker stream piksel SOS 0xFFDA).',
    `Reached EOF without SOS; parsed ${segments.length} segments`
  );
}

function decodeCommentPreview(payload: Uint8Array): string {
  const raw = decodeUtf8Bytes(payload);
  const cleaned = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
  if (!cleaned) {
    return `${payload.byteLength} byte komentar biner`;
  }
  return cleaned.length > 140 ? `${cleaned.slice(0, 140)}…` : cleaned;
}

export function parseJpeg(input: ArrayBuffer | Uint8Array): InspectionResult {
  const bytes = toUint8Array(input);
  const structure = scanJpegStructure(bytes);

  const gps: MetadataEntry[] = [];
  const device: MetadataEntry[] = [];
  const datetime: MetadataEntry[] = [];
  const other: MetadataEntry[] = [];
  const detectedContainers: string[] = [];

  let dimensions: ImageDimensions | null = null;
  let gpsCoordinates: GpsCoordinates | null = null;
  let exifOrientation: number | null = null;
  let hasIccProfile = false;

  const addContainer = (label: string): void => {
    if (!detectedContainers.includes(label)) {
      detectedContainers.push(label);
    }
  };

  let commentIndex = 0;
  let vendorAppIndex = 0;

  for (const seg of structure.segments) {
    const payload = bytes.subarray(seg.payloadOffset, seg.segmentEnd);

    // Intrinsic image dimensions from SOF* frame header (not counted as removable metadata)
    if (isSofMarker(seg.marker) && payload.byteLength >= 5 && dimensions === null) {
      const height = (payload[1] << 8) | payload[2];
      const width = (payload[3] << 8) | payload[4];
      if (width > 0 && height > 0) {
        dimensions = { width, height };
      }
      continue;
    }

    // APP0 (0xFFE0): JFIF / JFXX
    if (seg.marker === 0xe0) {
      if (isJfifPayload(payload)) {
        const xThumb = payload[12];
        const yThumb = payload[13];
        if (xThumb > 0 || yThumb > 0 || payload.byteLength > 14) {
          addContainer('JFIF Thumbnail');
          other.push({
            id: `jfif-thumb-${seg.markerStart}`,
            category: 'other',
            label: 'Thumbnail RGB Tersemat (APP0 JFIF)',
            value:
              xThumb > 0 && yThumb > 0
                ? `${xThumb} × ${yThumb} px (${payload.byteLength - 14} byte)`
                : `${payload.byteLength - 14} byte data tambahan JFIF`,
            tagHex: '0xFFE0',
            sensitive: true,
          });
        }
      } else if (isJfxxPayload(payload)) {
        addContainer('JFXX Thumbnail');
        other.push({
          id: `jfxx-thumb-${seg.markerStart}`,
          category: 'other',
          label: 'Ekstensi Thumbnail JFXX (APP0)',
          value: `${payload.byteLength} byte gambar pratinjau`,
          tagHex: '0xFFE0',
          sensitive: true,
        });
      } else {
        addContainer('APP0 Vendor');
        other.push({
          id: `app0-vendor-${seg.markerStart}`,
          category: 'other',
          label: 'Segmen Aplikasi APP0 Non-Standar',
          value: `${payload.byteLength} byte`,
          tagHex: '0xFFE0',
        });
      }
      continue;
    }

    // APP1 (0xFFE1): EXIF or XMP
    if (seg.marker === 0xe1) {
      if (hasExifApp1Prefix(payload)) {
        const parsedExif = parseExifTiff(payload);
        addContainer(
          parsedExif.endianness === 'II'
            ? 'EXIF (Little-Endian II)'
            : 'EXIF (Big-Endian MM)'
        );
        if (parsedExif.gps.length > 0) {
          addContainer('GPS IFD');
        }
        gps.push(...parsedExif.gps);
        device.push(...parsedExif.device);
        datetime.push(...parsedExif.datetime);
        other.push(...parsedExif.other);

        if (parsedExif.gpsCoordinates !== null && gpsCoordinates === null) {
          gpsCoordinates = parsedExif.gpsCoordinates;
        }
        if (parsedExif.orientation !== null && exifOrientation === null) {
          exifOrientation = parsedExif.orientation;
        }
      } else if (
        startsWithAscii(payload, ASCII_XMP_STD) ||
        startsWithAscii(payload, ASCII_XMP_EXT)
      ) {
        addContainer('Adobe XMP');
        other.push({
          id: `xmp-${seg.markerStart}`,
          category: 'other',
          label: 'Paket Metadata XMP (APP1)',
          value: `${payload.byteLength} byte dokumen XML/RDF`,
          tagHex: '0xFFE1',
          sensitive: true,
        });
      } else {
        vendorAppIndex++;
        addContainer('APP1 Vendor');
        other.push({
          id: `app1-other-${vendorAppIndex}`,
          category: 'other',
          label: 'Segmen Metadata APP1 Lainnya',
          value: `${payload.byteLength} byte`,
          tagHex: '0xFFE1',
        });
      }
      continue;
    }

    // APP2 (0xFFE2): ICC_PROFILE (preserved) vs non-ICC metadata (removed)
    if (seg.marker === 0xe2) {
      if (isIccProfilePayload(payload)) {
        hasIccProfile = true;
      } else {
        vendorAppIndex++;
        addContainer('APP2 Metadata');
        other.push({
          id: `app2-vendor-${vendorAppIndex}`,
          category: 'other',
          label: 'Segmen Aplikasi APP2 (Non-ICC)',
          value: `${payload.byteLength} byte`,
          tagHex: '0xFFE2',
        });
      }
      continue;
    }

    // APP13 (0xFFED): IPTC / Photoshop IRB
    if (seg.marker === 0xed) {
      addContainer('IPTC / Photoshop');
      const isPs = startsWithAscii(payload, ASCII_PHOTOSHOP);
      other.push({
        id: `iptc-${seg.markerStart}`,
        category: 'other',
        label: isPs ? 'Metadata IPTC / Photoshop (APP13)' : 'Segmen Metadata APP13',
        value: `${payload.byteLength} byte blok atribut informasi`,
        tagHex: '0xFFED',
        sensitive: true,
      });
      continue;
    }

    // APP14 (0xFFEE): Keep standard 12-byte Adobe color transform; flag any non-standard APP14
    if (seg.marker === 0xee) {
      if (!isStandardAdobeApp14Payload(payload)) {
        vendorAppIndex++;
        addContainer('APP14 Non-Standar');
        other.push({
          id: `app14-vendor-${vendorAppIndex}`,
          category: 'other',
          label: 'Segmen APP14 Non-Standar',
          value: `${payload.byteLength} byte`,
          tagHex: '0xFFEE',
        });
      }
      continue;
    }

    // Other APPn segments: APP3..APP12 (0xE3..0xEC), APP15 (0xEF)
    if ((seg.marker >= 0xe3 && seg.marker <= 0xec) || seg.marker === 0xef) {
      const appNum = seg.marker - 0xe0;
      vendorAppIndex++;
      addContainer(`APP${appNum}`);
      other.push({
        id: `app${appNum}-${vendorAppIndex}`,
        category: 'other',
        label: `Segmen Aplikasi Vendor (APP${appNum})`,
        value: `${payload.byteLength} byte`,
        tagHex: `0xFF${seg.marker.toString(16).toUpperCase()}`,
      });
      continue;
    }

    // COM (0xFFFE): JPEG Comment
    if (seg.marker === 0xfe) {
      commentIndex++;
      addContainer('Komentar COM');
      other.push({
        id: `com-${commentIndex}`,
        category: 'other',
        label: 'Komentar Teks Tersemat (COM)',
        value: decodeCommentPreview(payload),
        tagHex: '0xFFFE',
        sensitive: true,
      });
      continue;
    }
  }

  // Trailing data after EOI (if any non-null bytes appended behind 0xFFD9)
  if (structure.eoiEndOffset < bytes.byteLength) {
    let hasNonZeroTrailing = false;
    for (let i = structure.eoiEndOffset; i < bytes.byteLength; i++) {
      if (bytes[i] !== 0x00) {
        hasNonZeroTrailing = true;
        break;
      }
    }
    if (hasNonZeroTrailing) {
      const trailingCount = bytes.byteLength - structure.eoiEndOffset;
      addContainer('Data Ekor Pasca-EOI');
      other.push({
        id: 'jpeg-trailing-bytes',
        category: 'other',
        label: 'Data Tambahan Setelah Penutup EOI',
        value: `${trailingCount} byte ekstra di belakang gambar utama`,
        sensitive: true,
      });
    }
  }

  const totalFields = gps.length + device.length + datetime.length + other.length;

  return {
    format: 'jpeg',
    mimeType: 'image/jpeg',
    magicSignature: 'FF D8 (JPEG SOI)',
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
