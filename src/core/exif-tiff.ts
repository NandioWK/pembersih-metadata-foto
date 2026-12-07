import { MalformedExifError } from './errors.ts';
import type { GpsCoordinates, MetadataEntry } from './types.ts';
import { decodeAsciiBytes, decodeUtf16Bytes, decodeUtf8Bytes } from './utf-decode.ts';

export type TiffEndianness = 'II' | 'MM';

export interface ParsedExifData {
  readonly endianness: TiffEndianness;
  readonly gps: MetadataEntry[];
  readonly device: MetadataEntry[];
  readonly datetime: MetadataEntry[];
  readonly other: MetadataEntry[];
  readonly gpsCoordinates: GpsCoordinates | null;
  readonly orientation: number | null;
  readonly hasThumbnailIfd: boolean;
}

const TIFF_TYPE_SIZES: Readonly<Record<number, number>> = {
  1: 1, // BYTE (uint8)
  2: 1, // ASCII
  3: 2, // SHORT (uint16)
  4: 4, // LONG (uint32)
  5: 8, // RATIONAL (2 x uint32)
  6: 1, // SBYTE (int8)
  7: 1, // UNDEFINED
  8: 2, // SSHORT (int16)
  9: 4, // SLONG (int32)
  10: 8, // SRATIONAL (2 x int32)
  11: 4, // FLOAT (float32)
  12: 8, // DOUBLE (float64)
  13: 4, // IFD pointer (uint32)
};

const ORIENTATION_LABELS: Readonly<Record<number, string>> = {
  1: 'Normal / Horizontal (1)',
  2: 'Cermin Horizontal (2)',
  3: 'Putar 180° (3)',
  4: 'Cermin Vertikal (4)',
  5: 'Cermin Horizontal & Putar 270° (5)',
  6: 'Putar 90° Searah Jarum Jam (6)',
  7: 'Cermin Horizontal & Putar 90° (7)',
  8: 'Putar 270° Searah Jarum Jam (8)',
};

const MAX_IFD_VISITS = 16;
const MAX_ENTRIES_PER_IFD = 4096;

interface RationalValue {
  readonly num: number;
  readonly den: number;
}

interface RawIfdEntry {
  readonly tag: number;
  readonly type: number;
  readonly count: number;
  readonly valueOffset: number;
  readonly byteLength: number;
}

export function hasExifApp1Prefix(payload: Uint8Array): boolean {
  return (
    payload.byteLength >= 6 &&
    payload[0] === 0x45 && // 'E'
    payload[1] === 0x78 && // 'x'
    payload[2] === 0x69 && // 'i'
    payload[3] === 0x66 && // 'f'
    payload[4] === 0x00 &&
    payload[5] === 0x00
  );
}

function formatTagHex(tag: number): string {
  return `0x${tag.toString(16).toUpperCase().padStart(4, '0')}`;
}

function decodeCleanString(bytes: Uint8Array): string {
  let end = bytes.byteLength;
  while (end > 0 && bytes[end - 1] === 0x00) {
    end--;
  }
  if (end === 0) return '';
  const slice = bytes.subarray(0, end);
  const decoded = decodeUtf8Bytes(slice);
  return decoded.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
}

function decodeUserComment(bytes: Uint8Array): string {
  if (bytes.byteLength <= 8) {
    return decodeCleanString(bytes);
  }
  const prefix = decodeAsciiBytes(bytes.subarray(0, 8));
  if (prefix === 'ASCII\0\0\0' || prefix === '\0\0\0\0\0\0\0\0') {
    return decodeCleanString(bytes.subarray(8));
  }
  if (prefix === 'UNICODE\0') {
    const body = bytes.subarray(8);
    const isBe = body.byteLength >= 2 && body[0] === 0x00 && body[1] !== 0x00;
    const decoded = decodeUtf16Bytes(body, isBe);
    return decoded.replace(/\0/g, '').trim();
  }
  return decodeCleanString(bytes);
}

function readIntegers(
  view: DataView,
  entry: RawIfdEntry,
  littleEndian: boolean
): number[] {
  const results: number[] = [];
  const maxItems = Math.min(entry.count, 16);
  for (let i = 0; i < maxItems; i++) {
    const pos = entry.valueOffset + i * (TIFF_TYPE_SIZES[entry.type] ?? 1);
    switch (entry.type) {
      case 1:
      case 7:
        results.push(view.getUint8(pos));
        break;
      case 3:
        results.push(view.getUint16(pos, littleEndian));
        break;
      case 4:
      case 13:
        results.push(view.getUint32(pos, littleEndian));
        break;
      case 6:
        results.push(view.getInt8(pos));
        break;
      case 8:
        results.push(view.getInt16(pos, littleEndian));
        break;
      case 9:
        results.push(view.getInt32(pos, littleEndian));
        break;
      default:
        break;
    }
  }
  return results;
}

function readRationals(
  view: DataView,
  entry: RawIfdEntry,
  littleEndian: boolean
): RationalValue[] {
  if (entry.type !== 5 && entry.type !== 10) return [];
  const results: RationalValue[] = [];
  const maxItems = Math.min(entry.count, 8);
  for (let i = 0; i < maxItems; i++) {
    const pos = entry.valueOffset + i * 8;
    if (entry.type === 5) {
      results.push({
        num: view.getUint32(pos, littleEndian),
        den: view.getUint32(pos + 4, littleEndian),
      });
    } else {
      results.push({
        num: view.getInt32(pos, littleEndian),
        den: view.getInt32(pos + 4, littleEndian),
      });
    }
  }
  return results;
}

function rationalToNumber(r: RationalValue): number | null {
  if (r.den === 0) return null;
  const val = r.num / r.den;
  return Number.isFinite(val) ? val : null;
}

function formatExposureTime(r: RationalValue): string {
  const val = rationalToNumber(r);
  if (val === null || val <= 0) return `${r.num}/${r.den} dtk`;
  if (val >= 1) {
    return `${Number(val.toFixed(2))} dtk`;
  }
  const reciprocal = Math.round(1 / val);
  return `1/${reciprocal} dtk`;
}

function formatDmsSingle(
  deg: number,
  min: number,
  sec: number,
  ref: 'N' | 'S' | 'E' | 'W'
): string {
  return `${Math.floor(deg)}° ${Math.floor(min)}' ${sec.toFixed(2)}" ${ref}`;
}

function convertDmsToDecimal(
  rationals: readonly RationalValue[],
  ref: 'N' | 'S' | 'E' | 'W'
): { decimal: number; dmsFormatted: string } | null {
  if (rationals.length < 3) return null;
  const d = rationalToNumber(rationals[0]);
  const m = rationalToNumber(rationals[1]);
  const s = rationalToNumber(rationals[2]);
  if (d === null || m === null || s === null) return null;
  if (d < 0 || m < 0 || s < 0) return null;

  // Normalize fractional degrees/minutes cleanly
  const magnitude = d + m / 60 + s / 3600;
  const sign = ref === 'S' || ref === 'W' ? -1 : 1;
  const decimal = magnitude * sign;

  // Reconstruct canonical D/M/S for display in case camera stored fractional minutes
  const wholeDeg = Math.floor(magnitude);
  const remMin = (magnitude - wholeDeg) * 60;
  const wholeMin = Math.floor(remMin);
  const secVal = (remMin - wholeMin) * 60;

  return {
    decimal,
    dmsFormatted: formatDmsSingle(wholeDeg, wholeMin, Math.max(0, secVal), ref),
  };
}

/**
 * Membangun segmen APP1 EXIF minimal (36 byte total: 2B marker + 2B length + 32B payload)
 * yang HANYA menyimpan tag Orientation (0x0112) tanpa data GPS, perangkat, atau waktu.
 */
export function buildMinimalOrientationApp1Segment(orientation: number): Uint8Array {
  const safeOrientation =
    Number.isInteger(orientation) && orientation >= 1 && orientation <= 8 ? orientation : 1;

  return new Uint8Array([
    0xff, 0xe1, // APP1 Marker
    0x00, 0x22, // Segment length = 34 bytes (excludes FF E1)
    0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
    0x4d, 0x4d, // "MM" Big-Endian TIFF header
    0x00, 0x2a, // TIFF magic 42
    0x00, 0x00, 0x00, 0x08, // IFD0 offset = 8
    0x00, 0x01, // IFD0 entry count = 1
    0x01, 0x12, // Tag 0x0112 (Orientation)
    0x00, 0x03, // Type 3 (SHORT / uint16)
    0x00, 0x00, 0x00, 0x01, // Count = 1
    0x00, safeOrientation, 0x00, 0x00, // Left-justified SHORT value
    0x00, 0x00, 0x00, 0x00, // Next IFD offset = 0
  ]);
}

/**
 * Mem-parse payload EXIF/TIFF secara murni di level byte (mendukung prefix "Exif\0\0" maupun header TIFF langsung).
 * Melempar MalformedExifError untuk header rusak, offset di luar batas buffer, atau siklus pointer IFD.
 */
export function parseExifTiff(payload: Uint8Array): ParsedExifData {
  const tiffBytes = hasExifApp1Prefix(payload) ? payload.subarray(6) : payload;

  if (tiffBytes.byteLength < 8) {
    throw new MalformedExifError(
      'Segmen EXIF/TIFF terlalu pendek (kurang dari 8 byte header TIFF).',
      `TIFF byteLength=${tiffBytes.byteLength}`
    );
  }

  const view = new DataView(tiffBytes.buffer, tiffBytes.byteOffset, tiffBytes.byteLength);
  const byteOrderMark = view.getUint16(0, false);

  let littleEndian: boolean;
  let endianness: TiffEndianness;
  if (byteOrderMark === 0x4949) {
    littleEndian = true;
    endianness = 'II';
  } else if (byteOrderMark === 0x4d4d) {
    littleEndian = false;
    endianness = 'MM';
  } else {
    throw new MalformedExifError(
      'Header byte-order EXIF/TIFF tidak valid (harus "II" little-endian atau "MM" big-endian).',
      `Invalid byteOrder=0x${byteOrderMark.toString(16)}`
    );
  }

  const tiffMagic = view.getUint16(2, littleEndian);
  if (tiffMagic !== 0x002a) {
    throw new MalformedExifError(
      'Penanda magic TIFF di dalam segmen EXIF tidak valid (bukan 0x002A).',
      `Invalid TIFF magic=0x${tiffMagic.toString(16)}`
    );
  }

  const ifd0Offset = view.getUint32(4, littleEndian);
  if (ifd0Offset < 8 || ifd0Offset + 2 > view.byteLength) {
    throw new MalformedExifError(
      'Offset direktori utama EXIF (IFD0) menunjuk ke luar batas buffer segmen.',
      `ifd0Offset=${ifd0Offset}, tiffLength=${view.byteLength}`
    );
  }

  const visitedIfds = new Set<number>();

  function readValidatedIfd(
    ifdOffset: number,
    ifdLabel: string
  ): { entries: RawIfdEntry[]; nextIfdOffset: number } {
    if (visitedIfds.has(ifdOffset)) {
      throw new MalformedExifError(
        `Terdeteksi referensi offset IFD siklik pada ${ifdLabel} (proteksi infinite loop).`,
        `Cyclic IFD offset=${ifdOffset}`
      );
    }
    if (visitedIfds.size >= MAX_IFD_VISITS) {
      throw new MalformedExifError(
        'Rantai direktori IFD pada EXIF melebihi batas kedalaman aman.',
        `Visited IFD count=${visitedIfds.size}`
      );
    }
    if (ifdOffset < 8 || ifdOffset + 2 > view.byteLength) {
      throw new MalformedExifError(
        `Offset direktori ${ifdLabel} berada di luar batas buffer EXIF/TIFF.`,
        `ifdOffset=${ifdOffset}, tiffLength=${view.byteLength}`
      );
    }

    visitedIfds.add(ifdOffset);

    const entryCount = view.getUint16(ifdOffset, littleEndian);
    if (entryCount > MAX_ENTRIES_PER_IFD) {
      throw new MalformedExifError(
        `Jumlah entri pada ${ifdLabel} tidak wajar dan melebihi batas aman.`,
        `entryCount=${entryCount}`
      );
    }

    const tableEnd = ifdOffset + 2 + entryCount * 12 + 4;
    if (tableEnd > view.byteLength) {
      throw new MalformedExifError(
        `Tabel entri ${ifdLabel} terpotong atau melampaui ukuran segmen EXIF.`,
        `tableEnd=${tableEnd}, tiffLength=${view.byteLength}`
      );
    }

    const entries: RawIfdEntry[] = [];
    for (let i = 0; i < entryCount; i++) {
      const entryPos = ifdOffset + 2 + i * 12;
      const tag = view.getUint16(entryPos, littleEndian);
      const type = view.getUint16(entryPos + 2, littleEndian);
      const count = view.getUint32(entryPos + 4, littleEndian);

      const unitSize = TIFF_TYPE_SIZES[type];
      if (unitSize === undefined) {
        // Unknown vendor TIFF type: validate conservatively assuming >= 1 byte per element
        if (count > view.byteLength) {
          throw new MalformedExifError(
            `Ukuran elemen tag ${formatTagHex(tag)} pada ${ifdLabel} melampaui ukuran buffer.`,
            `Unknown type=${type}, count=${count}`
          );
        }
        if (count > 4) {
          const ptr = view.getUint32(entryPos + 8, littleEndian);
          if (ptr < 8 || ptr + count > view.byteLength) {
            throw new MalformedExifError(
              `Offset data tag ${formatTagHex(tag)} pada ${ifdLabel} berada di luar batas buffer.`,
              `ptr=${ptr}, count=${count}, tiffLength=${view.byteLength}`
            );
          }
        }
        continue;
      }

      if (count > Math.floor(view.byteLength / unitSize) && count * unitSize > 4) {
        throw new MalformedExifError(
          `Ukuran data tag ${formatTagHex(tag)} pada ${ifdLabel} melampaui batas buffer EXIF.`,
          `count=${count}, unitSize=${unitSize}, tiffLength=${view.byteLength}`
        );
      }

      const totalBytes = count * unitSize;
      let valueOffset: number;
      if (totalBytes <= 4) {
        // Left-justified inline value within bytes 8..11 for BOTH II and MM
        valueOffset = entryPos + 8;
      } else {
        valueOffset = view.getUint32(entryPos + 8, littleEndian);
        if (valueOffset < 8 || valueOffset + totalBytes > view.byteLength) {
          throw new MalformedExifError(
            `Pointer nilai tag ${formatTagHex(tag)} pada ${ifdLabel} menunjuk ke luar batas buffer EXIF.`,
            `valueOffset=${valueOffset}, totalBytes=${totalBytes}, tiffLength=${view.byteLength}`
          );
        }
      }

      entries.push({
        tag,
        type,
        count,
        valueOffset,
        byteLength: totalBytes,
      });
    }

    const nextIfdOffset = view.getUint32(ifdOffset + 2 + entryCount * 12, littleEndian);
    return { entries, nextIfdOffset };
  }

  const ifd0 = readValidatedIfd(ifd0Offset, 'IFD0');

  let exifSubIfdEntries: RawIfdEntry[] = [];
  let gpsIfdEntries: RawIfdEntry[] = [];
  let hasThumbnailIfd = false;

  // Validate IFD1 (thumbnail directory) if present
  if (ifd0.nextIfdOffset !== 0) {
    readValidatedIfd(ifd0.nextIfdOffset, 'IFD1 (Thumbnail)');
    hasThumbnailIfd = true;
  }

  // Locate Exif SubIFD (0x8769) and GPS IFD (0x8825) pointers inside IFD0
  for (const entry of ifd0.entries) {
    if (entry.tag === 0x8769 && entry.count >= 1) {
      const ptrs = readIntegers(view, entry, littleEndian);
      if (ptrs.length > 0 && ptrs[0] !== 0) {
        exifSubIfdEntries = readValidatedIfd(ptrs[0], 'Exif SubIFD').entries;
      }
    } else if (entry.tag === 0x8825 && entry.count >= 1) {
      const ptrs = readIntegers(view, entry, littleEndian);
      if (ptrs.length > 0 && ptrs[0] !== 0) {
        gpsIfdEntries = readValidatedIfd(ptrs[0], 'GPS IFD').entries;
      }
    }
  }

  const gpsEntries: MetadataEntry[] = [];
  const deviceEntries: MetadataEntry[] = [];
  const datetimeEntries: MetadataEntry[] = [];
  const otherEntries: MetadataEntry[] = [];

  let orientation: number | null = null;
  let exifWidth: number | null = null;
  let exifHeight: number | null = null;
  const shootingSummaryParts: string[] = [];
  let unrecognizedTagCount = 0;

  const readEntryString = (entry: RawIfdEntry): string =>
    decodeCleanString(tiffBytes.subarray(entry.valueOffset, entry.valueOffset + entry.byteLength));

  // Process IFD0 + Exif SubIFD entries
  const combinedMainEntries = [...ifd0.entries, ...exifSubIfdEntries];
  const seenSemanticIds = new Set<string>();

  const pushUnique = (target: MetadataEntry[], item: MetadataEntry): void => {
    if (!item.value) return;
    if (seenSemanticIds.has(item.id)) return;
    seenSemanticIds.add(item.id);
    target.push(item);
  };

  for (const entry of combinedMainEntries) {
    // Skip directory pointer tags themselves
    if (entry.tag === 0x8769 || entry.tag === 0x8825 || entry.tag === 0xa005) {
      continue;
    }

    const hex = formatTagHex(entry.tag);
    switch (entry.tag) {
      // --- PERANGKAT (DEVICE) ---
      case 0x010f: {
        pushUnique(deviceEntries, {
          id: 'exif-make',
          category: 'device',
          label: 'Pabrikan Perangkat (Make)',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0x0110: {
        pushUnique(deviceEntries, {
          id: 'exif-model',
          category: 'device',
          label: 'Model Kamera / Ponsel',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0xa433: {
        pushUnique(deviceEntries, {
          id: 'exif-lens-make',
          category: 'device',
          label: 'Pabrikan Lensa',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0xa434: {
        pushUnique(deviceEntries, {
          id: 'exif-lens-model',
          category: 'device',
          label: 'Model Lensa',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0x0131: {
        pushUnique(deviceEntries, {
          id: 'exif-software',
          category: 'device',
          label: 'Perangkat Lunak / Firmware',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0xa431: {
        pushUnique(deviceEntries, {
          id: 'exif-body-serial',
          category: 'device',
          label: 'Nomor Seri Kamera',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0xa435: {
        pushUnique(deviceEntries, {
          id: 'exif-lens-serial',
          category: 'device',
          label: 'Nomor Seri Lensa',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0x829a: {
        const rats = readRationals(view, entry, littleEndian);
        if (rats.length > 0) {
          shootingSummaryParts.push(formatExposureTime(rats[0]));
        }
        break;
      }
      case 0x829d: {
        const rats = readRationals(view, entry, littleEndian);
        const fVal = rats.length > 0 ? rationalToNumber(rats[0]) : null;
        if (fVal !== null && fVal > 0) {
          shootingSummaryParts.push(`f/${Number(fVal.toFixed(1))}`);
        }
        break;
      }
      case 0x8827: {
        const ints = readIntegers(view, entry, littleEndian);
        if (ints.length > 0 && ints[0] > 0) {
          shootingSummaryParts.push(`ISO ${ints[0]}`);
        }
        break;
      }
      case 0x920a: {
        const rats = readRationals(view, entry, littleEndian);
        const focal = rats.length > 0 ? rationalToNumber(rats[0]) : null;
        if (focal !== null && focal > 0) {
          shootingSummaryParts.push(`${Number(focal.toFixed(1))} mm`);
        }
        break;
      }

      // --- WAKTU (DATETIME) ---
      case 0x9003: {
        pushUnique(datetimeEntries, {
          id: 'exif-datetime-original',
          category: 'datetime',
          label: 'Waktu Pemotretan Asli (DateTimeOriginal)',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0x9004: {
        pushUnique(datetimeEntries, {
          id: 'exif-create-date',
          category: 'datetime',
          label: 'Waktu Pembuatan Digital (CreateDate)',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0x0132: {
        pushUnique(datetimeEntries, {
          id: 'exif-modify-date',
          category: 'datetime',
          label: 'Waktu Modifikasi (ModifyDate)',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0x9010:
      case 0x9011:
      case 0x9012: {
        pushUnique(datetimeEntries, {
          id: `exif-tz-${entry.tag}`,
          category: 'datetime',
          label: 'Zona Waktu Lokal (OffsetTime)',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }

      // --- LAINNYA (OTHER) ---
      case 0x0112: {
        const ints = readIntegers(view, entry, littleEndian);
        if (ints.length > 0) {
          orientation = ints[0];
          pushUnique(otherEntries, {
            id: 'exif-orientation',
            category: 'other',
            label: 'Orientasi Tampilan (Orientation)',
            value: ORIENTATION_LABELS[ints[0]] ?? `Kode ${ints[0]}`,
            tagHex: hex,
          });
        }
        break;
      }
      case 0x0100:
      case 0xa002: {
        const ints = readIntegers(view, entry, littleEndian);
        if (ints.length > 0 && ints[0] > 0) {
          exifWidth = ints[0];
        }
        break;
      }
      case 0x0101:
      case 0xa003: {
        const ints = readIntegers(view, entry, littleEndian);
        if (ints.length > 0 && ints[0] > 0) {
          exifHeight = ints[0];
        }
        break;
      }
      case 0x013b: {
        pushUnique(otherEntries, {
          id: 'exif-artist',
          category: 'other',
          label: 'Pemilik / Fotografer (Artist)',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0xa430: {
        pushUnique(otherEntries, {
          id: 'exif-owner-name',
          category: 'other',
          label: 'Nama Pemilik Kamera',
          value: readEntryString(entry),
          tagHex: hex,
          sensitive: true,
        });
        break;
      }
      case 0x8298: {
        pushUnique(otherEntries, {
          id: 'exif-copyright',
          category: 'other',
          label: 'Hak Cipta (Copyright)',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0x010e: {
        pushUnique(otherEntries, {
          id: 'exif-description',
          category: 'other',
          label: 'Deskripsi Gambar',
          value: readEntryString(entry),
          tagHex: hex,
        });
        break;
      }
      case 0x9286: {
        const commentText = decodeUserComment(
          tiffBytes.subarray(entry.valueOffset, entry.valueOffset + entry.byteLength)
        );
        pushUnique(otherEntries, {
          id: 'exif-user-comment',
          category: 'other',
          label: 'Komentar Pengguna (UserComment)',
          value: commentText,
          tagHex: hex,
        });
        break;
      }
      case 0x927c: {
        pushUnique(otherEntries, {
          id: 'exif-makernote',
          category: 'other',
          label: 'Catatan Internal Pabrikan (MakerNote)',
          value: `${entry.byteLength} byte data biner vendor`,
          tagHex: hex,
        });
        break;
      }
      default: {
        unrecognizedTagCount++;
        break;
      }
    }
  }

  if (shootingSummaryParts.length > 0) {
    pushUnique(deviceEntries, {
      id: 'exif-shooting-params',
      category: 'device',
      label: 'Parameter Eksposur',
      value: shootingSummaryParts.join(' · '),
    });
  }

  if (exifWidth !== null && exifHeight !== null) {
    pushUnique(otherEntries, {
      id: 'exif-dimensions',
      category: 'other',
      label: 'Dimensi Tercatat EXIF',
      value: `${exifWidth} × ${exifHeight} px`,
      tagHex: '0xA002/0xA003',
    });
  }

  if (hasThumbnailIfd) {
    pushUnique(otherEntries, {
      id: 'exif-thumbnail-ifd1',
      category: 'other',
      label: 'Thumbnail EXIF Tersemat (IFD1)',
      value: 'Terdeteksi (berisiko menyimpan pratinjau asli sebelum foto dipotong)',
      sensitive: true,
    });
  }

  // --- LOKASI / GPS (GPS IFD 0x8825) ---
  let latRef: 'N' | 'S' | null = null;
  let lonRef: 'E' | 'W' | null = null;
  let latRationals: RationalValue[] = [];
  let lonRationals: RationalValue[] = [];
  let altitudeRef = 0;
  let altitudeMeters: number | undefined;
  let gpsDateStamp = '';
  let gpsTimeStamp = '';
  let gpsMapDatum = '';
  let extraGpsTagCount = 0;

  for (const entry of gpsIfdEntries) {
    switch (entry.tag) {
      case 0x0001: {
        const s = readEntryString(entry).toUpperCase();
        if (s.startsWith('N')) latRef = 'N';
        else if (s.startsWith('S')) latRef = 'S';
        break;
      }
      case 0x0002: {
        latRationals = readRationals(view, entry, littleEndian);
        break;
      }
      case 0x0003: {
        const s = readEntryString(entry).toUpperCase();
        if (s.startsWith('E')) lonRef = 'E';
        else if (s.startsWith('W')) lonRef = 'W';
        break;
      }
      case 0x0004: {
        lonRationals = readRationals(view, entry, littleEndian);
        break;
      }
      case 0x0005: {
        const ints = readIntegers(view, entry, littleEndian);
        if (ints.length > 0) altitudeRef = ints[0];
        break;
      }
      case 0x0006: {
        const rats = readRationals(view, entry, littleEndian);
        const alt = rats.length > 0 ? rationalToNumber(rats[0]) : null;
        if (alt !== null) {
          altitudeMeters = altitudeRef === 1 ? -Math.abs(alt) : alt;
        }
        break;
      }
      case 0x0007: {
        const rats = readRationals(view, entry, littleEndian);
        if (rats.length >= 3) {
          const h = rationalToNumber(rats[0]);
          const m = rationalToNumber(rats[1]);
          const s = rationalToNumber(rats[2]);
          if (h !== null && m !== null && s !== null) {
            const hh = String(Math.floor(h)).padStart(2, '0');
            const mm = String(Math.floor(m)).padStart(2, '0');
            const ss = String(Math.floor(s)).padStart(2, '0');
            gpsTimeStamp = `${hh}:${mm}:${ss} UTC`;
          }
        }
        break;
      }
      case 0x0012: {
        gpsMapDatum = readEntryString(entry);
        break;
      }
      case 0x001d: {
        gpsDateStamp = readEntryString(entry);
        break;
      }
      default: {
        extraGpsTagCount++;
        break;
      }
    }
  }

  // Adjust altitude sign in case tag 0x0005 appeared before/after 0x0006
  if (altitudeMeters !== undefined && altitudeRef === 1 && altitudeMeters > 0) {
    altitudeMeters = -altitudeMeters;
  }

  let gpsCoordinates: GpsCoordinates | null = null;
  if (latRationals.length >= 3 && lonRationals.length >= 3) {
    const resolvedLatRef: 'N' | 'S' = latRef ?? 'N';
    const resolvedLonRef: 'E' | 'W' = lonRef ?? 'E';
    const latConv = convertDmsToDecimal(latRationals, resolvedLatRef);
    const lonConv = convertDmsToDecimal(lonRationals, resolvedLonRef);

    if (
      latConv !== null &&
      lonConv !== null &&
      Math.abs(latConv.decimal) <= 90 &&
      Math.abs(lonConv.decimal) <= 180
    ) {
      const decimalText = `${latConv.decimal.toFixed(6)}, ${lonConv.decimal.toFixed(6)}`;
      const dmsText = `${latConv.dmsFormatted}, ${lonConv.dmsFormatted}`;
      const combinedTimestamp = [gpsDateStamp, gpsTimeStamp].filter(Boolean).join(' ') || undefined;

      gpsCoordinates = {
        latitude: Number(latConv.decimal.toFixed(6)),
        longitude: Number(lonConv.decimal.toFixed(6)),
        latitudeRef: resolvedLatRef,
        longitudeRef: resolvedLonRef,
        decimalText,
        dmsText,
        altitudeMeters:
          altitudeMeters !== undefined ? Number(altitudeMeters.toFixed(1)) : undefined,
        timestampUtc: combinedTimestamp,
        mapDatum: gpsMapDatum || undefined,
      };

      pushUnique(gpsEntries, {
        id: 'gps-decimal',
        category: 'gps',
        label: 'Koordinat GPS (Desimal)',
        value: decimalText,
        tagHex: '0x0001..0x0004',
        sensitive: true,
      });

      pushUnique(gpsEntries, {
        id: 'gps-dms',
        category: 'gps',
        label: 'Koordinat GPS (DMS)',
        value: dmsText,
        tagHex: '0x0002/0x0004',
        sensitive: true,
      });
    }
  }

  if (altitudeMeters !== undefined) {
    const seaLabel = altitudeMeters < 0 ? 'di bawah permukaan laut' : 'mdpl';
    pushUnique(gpsEntries, {
      id: 'gps-altitude',
      category: 'gps',
      label: 'Ketinggian Lokasi (Altitude)',
      value: `${Math.abs(Number(altitudeMeters.toFixed(1)))} ${seaLabel}`,
      tagHex: '0x0006',
      sensitive: true,
    });
  }

  if (gpsDateStamp || gpsTimeStamp) {
    pushUnique(gpsEntries, {
      id: 'gps-utc-time',
      category: 'gps',
      label: 'Waktu Satelit GPS',
      value: [gpsDateStamp, gpsTimeStamp].filter(Boolean).join(' '),
      tagHex: '0x0007/0x001D',
      sensitive: true,
    });
  }

  if (gpsMapDatum) {
    pushUnique(gpsEntries, {
      id: 'gps-datum',
      category: 'gps',
      label: 'Datum Geodetik',
      value: gpsMapDatum,
      tagHex: '0x0012',
    });
  }

  if (gpsEntries.length === 0 && (gpsIfdEntries.length > 0 || extraGpsTagCount > 0)) {
    pushUnique(gpsEntries, {
      id: 'gps-raw-tags',
      category: 'gps',
      label: 'Sub-Direktori GPS IFD',
      value: `${gpsIfdEntries.length} tag atribut GPS tercatat`,
      tagHex: '0x8825',
    });
  }

  // Ensure any EXIF block with only unrecognized/technical tags still registers as present metadata
  if (
    gpsEntries.length === 0 &&
    deviceEntries.length === 0 &&
    datetimeEntries.length === 0 &&
    otherEntries.length === 0
  ) {
    const labelValue =
      unrecognizedTagCount > 0
        ? `${unrecognizedTagCount} tag teknis EXIF/TIFF (${endianness})`
        : `Header kontainer EXIF/TIFF kosong (${endianness})`;
    otherEntries.push({
      id: 'exif-technical-tags',
      category: 'other',
      label: 'Atribut Teknis EXIF',
      value: labelValue,
    });
  } else if (unrecognizedTagCount > 0) {
    otherEntries.push({
      id: 'exif-extra-tags',
      category: 'other',
      label: 'Tag Teknis Kamera Tambahan',
      value: `${unrecognizedTagCount} tag EXIF teknis lainnya`,
    });
  }

  return {
    endianness,
    gps: gpsEntries,
    device: deviceEntries,
    datetime: datetimeEntries,
    other: otherEntries,
    gpsCoordinates,
    orientation,
    hasThumbnailIfd,
  };
}
