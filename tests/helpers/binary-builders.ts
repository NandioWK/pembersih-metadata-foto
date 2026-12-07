import type { TiffEndianness } from '../../src/core/exif-tiff.ts';

export interface SyntheticExifSpec {
  readonly endianness: TiffEndianness;
  readonly make: string;
  readonly model: string;
  readonly lensModel?: string;
  readonly software?: string;
  readonly dateTimeOriginal: string;
  readonly createDate?: string;
  readonly modifyDate?: string;
  readonly orientation?: number;
  readonly iso?: number;
  readonly artist?: string;
  readonly copyright?: string;
  readonly gps?: {
    readonly latRef: 'N' | 'S';
    readonly latDms: readonly [readonly [number, number], readonly [number, number], readonly [number, number]];
    readonly lonRef: 'E' | 'W';
    readonly lonDms: readonly [readonly [number, number], readonly [number, number], readonly [number, number]];
    readonly altitudeMeters?: readonly [number, number];
    readonly belowSeaLevel?: boolean;
  };
}

function encodeAsciiZ(str: string): Uint8Array {
  const bytes = new Uint8Array(str.length + 1);
  for (let i = 0; i < str.length; i++) {
    bytes[i] = str.charCodeAt(i) & 0x7f;
  }
  bytes[str.length] = 0x00;
  return bytes;
}

export function concatBuffers(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function wrapJpegSegment(
  marker: number,
  payload: Uint8Array,
  extraFillFF = 0
): Uint8Array {
  const segLen = payload.byteLength + 2;
  const out = new Uint8Array(2 + extraFillFF + segLen);
  for (let i = 0; i < 1 + extraFillFF; i++) {
    out[i] = 0xff;
  }
  out[1 + extraFillFF] = marker;
  out[2 + extraFillFF] = (segLen >>> 8) & 0xff;
  out[3 + extraFillFF] = segLen & 0xff;
  out.set(payload, 4 + extraFillFF);
  return out;
}

/**
 * Membangun payload TIFF murni (tanpa prefix "Exif\0\0") dengan dukungan penuh
 * Little-Endian ("II") maupun Big-Endian ("MM") sesuai spesifikasi TIFF 6.0.
 */
export function buildTiffPayload(spec: SyntheticExifSpec): Uint8Array {
  const le = spec.endianness === 'II';
  const buf = new Uint8Array(1024);
  const view = new DataView(buf.buffer);

  if (le) {
    buf[0] = 0x49;
    buf[1] = 0x49;
  } else {
    buf[0] = 0x4d;
    buf[1] = 0x4d;
  }
  view.setUint16(2, 0x002a, le);
  view.setUint32(4, 8, le); // IFD0 starts at byte 8

  type PendingEntry = {
    readonly tag: number;
    readonly type: number;
    readonly count: number;
    readonly writeValue: (entryOffset: number) => void;
  };

  let poolOffset = 420;

  const allocBytes = (data: Uint8Array): number => {
    const start = poolOffset;
    buf.set(data, start);
    poolOffset += data.byteLength + (data.byteLength & 1);
    return start;
  };

  const allocRationals = (pairs: readonly (readonly [number, number])[]): number => {
    const start = poolOffset;
    for (let i = 0; i < pairs.length; i++) {
      view.setUint32(start + i * 8, pairs[i][0], le);
      view.setUint32(start + i * 8 + 4, pairs[i][1], le);
    }
    poolOffset += pairs.length * 8;
    return start;
  };

  const makeAsciiEntry = (tag: number, text: string): PendingEntry => {
    const encoded = encodeAsciiZ(text);
    return {
      tag,
      type: 2,
      count: encoded.byteLength,
      writeValue(entryPos) {
        if (encoded.byteLength <= 4) {
          // Left-justified inline bytes
          buf.set(encoded, entryPos + 8);
        } else {
          const ptr = allocBytes(encoded);
          view.setUint32(entryPos + 8, ptr, le);
        }
      },
    };
  };

  const makeShortEntry = (tag: number, val: number): PendingEntry => ({
    tag,
    type: 3,
    count: 1,
    writeValue(entryPos) {
      // Left-justified SHORT at entryPos + 8 for BOTH II and MM
      view.setUint16(entryPos + 8, val, le);
    },
  });

  const makeLongEntry = (tag: number, val: number): PendingEntry => ({
    tag,
    type: 4,
    count: 1,
    writeValue(entryPos) {
      view.setUint32(entryPos + 8, val, le);
    },
  });

  const ifd0Entries: PendingEntry[] = [
    makeAsciiEntry(0x010f, spec.make),
    makeAsciiEntry(0x0110, spec.model),
  ];

  if (spec.orientation !== undefined) {
    ifd0Entries.push(makeShortEntry(0x0112, spec.orientation));
  }
  if (spec.software) {
    ifd0Entries.push(makeAsciiEntry(0x0131, spec.software));
  }
  if (spec.modifyDate) {
    ifd0Entries.push(makeAsciiEntry(0x0132, spec.modifyDate));
  }
  if (spec.artist) {
    ifd0Entries.push(makeAsciiEntry(0x013b, spec.artist));
  }
  if (spec.copyright) {
    ifd0Entries.push(makeAsciiEntry(0x8298, spec.copyright));
  }

  const exifSubEntries: PendingEntry[] = [
    makeAsciiEntry(0x9003, spec.dateTimeOriginal),
  ];
  if (spec.createDate) {
    exifSubEntries.push(makeAsciiEntry(0x9004, spec.createDate));
  }
  if (spec.iso !== undefined) {
    exifSubEntries.push(makeShortEntry(0x8827, spec.iso));
  }
  if (spec.lensModel) {
    exifSubEntries.push(makeAsciiEntry(0xa434, spec.lensModel));
  }

  const gpsEntries: PendingEntry[] = [];
  if (spec.gps) {
    const g = spec.gps;
    gpsEntries.push(makeAsciiEntry(0x0001, g.latRef));
    gpsEntries.push({
      tag: 0x0002,
      type: 5,
      count: 3,
      writeValue(entryPos) {
        view.setUint32(entryPos + 8, allocRationals(g.latDms), le);
      },
    });
    gpsEntries.push(makeAsciiEntry(0x0003, g.lonRef));
    gpsEntries.push({
      tag: 0x0004,
      type: 5,
      count: 3,
      writeValue(entryPos) {
        view.setUint32(entryPos + 8, allocRationals(g.lonDms), le);
      },
    });
    if (g.altitudeMeters) {
      const altPair = g.altitudeMeters;
      gpsEntries.push({
        tag: 0x0005,
        type: 1,
        count: 1,
        writeValue(entryPos) {
          buf[entryPos + 8] = g.belowSeaLevel ? 1 : 0;
        },
      });
      gpsEntries.push({
        tag: 0x0006,
        type: 5,
        count: 1,
        writeValue(entryPos) {
          view.setUint32(entryPos + 8, allocRationals([altPair]), le);
        },
      });
    }
  }

  // Reserve slots in IFD0 for Exif SubIFD (0x8769) and optional GPS IFD (0x8825)
  const hasGps = gpsEntries.length > 0;
  const totalIfd0Count = ifd0Entries.length + 1 + (hasGps ? 1 : 0);
  const exifIfdOffset = 8 + 2 + totalIfd0Count * 12 + 4;
  const gpsIfdOffset = exifIfdOffset + 2 + exifSubEntries.length * 12 + 4;

  ifd0Entries.push(makeLongEntry(0x8769, exifIfdOffset));
  if (hasGps) {
    ifd0Entries.push(makeLongEntry(0x8825, gpsIfdOffset));
  }

  // Sort entries ascending by tag ID per TIFF 6.0 spec
  ifd0Entries.sort((a, b) => a.tag - b.tag);
  exifSubEntries.sort((a, b) => a.tag - b.tag);
  gpsEntries.sort((a, b) => a.tag - b.tag);

  const writeIfdBlock = (startOffset: number, list: readonly PendingEntry[]): void => {
    view.setUint16(startOffset, list.length, le);
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const pos = startOffset + 2 + i * 12;
      view.setUint16(pos, e.tag, le);
      view.setUint16(pos + 2, e.type, le);
      view.setUint32(pos + 4, e.count, le);
      e.writeValue(pos);
    }
    view.setUint32(startOffset + 2 + list.length * 12, 0, le);
  };

  writeIfdBlock(8, ifd0Entries);
  writeIfdBlock(exifIfdOffset, exifSubEntries);
  if (hasGps) {
    writeIfdBlock(gpsIfdOffset, gpsEntries);
  }

  return buf.subarray(0, poolOffset);
}

export function buildExifApp1Segment(spec: SyntheticExifSpec, extraFillFF = 0): Uint8Array {
  const exifPrefix = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]);
  const tiff = buildTiffPayload(spec);
  return wrapJpegSegment(0xe1, concatBuffers([exifPrefix, tiff]), extraFillFF);
}

/**
 * Membangun JPEG biner lengkap dengan opsi segmen metadata dan payload piksel SOS..EOI kustom.
 */
export function buildSyntheticJpeg(options?: {
  readonly appSegments?: readonly Uint8Array[];
  readonly entropyPayloadSize?: number;
  readonly extraFillFFOnDqt?: number;
}): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  const jfif = new Uint8Array([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);

  const dqtPayload = new Uint8Array(65);
  dqtPayload[0] = 0x00;
  dqtPayload.fill(0x10, 1);
  const dqt = wrapJpegSegment(0xdb, dqtPayload, options?.extraFillFFOnDqt ?? 0);

  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b,
    0x08, 0x00, 0x10, 0x00, 0x20, // 32 x 16 px
    0x01, 0x01, 0x11, 0x00,
  ]);

  const dht = new Uint8Array([
    0xff, 0xc4, 0x00, 0x14, 0x00,
    0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x00,
  ]);

  const sosHeader = new Uint8Array([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
  ]);

  const entropySize = options?.entropyPayloadSize ?? 64;
  const entropy = new Uint8Array(entropySize);
  // Populate deterministic non-trivial pattern WITH valid 0xFF 0x00 byte-stuffing and RST0 (0xFFD0)
  for (let i = 0; i < entropySize; i++) {
    const val = (i * 73 + 19) & 0xff;
    entropy[i] = val === 0xff ? 0xfe : val;
  }
  if (entropySize >= 12) {
    // Inject explicit byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0 inside scan data
    entropy[2] = 0xff;
    entropy[3] = 0x00;
    entropy[7] = 0xff;
    entropy[8] = 0xd0;
  }

  const eoi = new Uint8Array([0xff, 0xd9]);

  return concatBuffers([
    soi,
    jfif,
    ...(options?.appSegments ?? []),
    dqt,
    sof0,
    dht,
    sosHeader,
    entropy,
    eoi,
  ]);
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildPngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.byteLength);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.byteLength, false);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(chunk.subarray(4, 8 + data.byteLength)), false);
  return chunk;
}

export function buildSyntheticPng(extraChunks: readonly Uint8Array[] = []): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array([
    0x00, 0x00, 0x00, 0x04, // width = 4
    0x00, 0x00, 0x00, 0x04, // height = 4
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);
  const idat = new Uint8Array([0x78, 0x01, 0x01, 0x01, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return concatBuffers([
    sig,
    buildPngChunk('IHDR', ihdr),
    ...extraChunks,
    buildPngChunk('IDAT', idat),
    buildPngChunk('IEND', new Uint8Array(0)),
  ]);
}

export function buildWebpSubchunk(fourCC: string, payload: Uint8Array): Uint8Array {
  const pad = payload.byteLength & 1;
  const out = new Uint8Array(8 + payload.byteLength + pad);
  const view = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = fourCC.charCodeAt(i);
  view.setUint32(4, payload.byteLength, true);
  out.set(payload, 8);
  return out;
}

export function buildSyntheticWebp(options?: {
  readonly exifTiff?: Uint8Array;
  readonly xmpXml?: string;
  readonly includeIcc?: boolean;
}): Uint8Array {
  // Minimal lossless VP8L 1x1 pixel bitstream
  const vp8lPayload = new Uint8Array([0x2f, 0x00, 0x00, 0x00, 0x00, 0x88, 0x88, 0x08]);
  const subchunks: Uint8Array[] = [];

  const hasExif = options?.exifTiff !== undefined;
  const hasXmp = options?.xmpXml !== undefined;
  const hasIcc = options?.includeIcc === true;

  if (hasExif || hasXmp || hasIcc) {
    let flags = 0;
    if (hasIcc) flags |= 0x20;
    if (hasExif) flags |= 0x08;
    if (hasXmp) flags |= 0x04;
    // 10-byte VP8X payload: flags (1B), reserved (3B), width-1 (24-bit LE), height-1 (24-bit LE)
    const vp8x = new Uint8Array([flags, 0, 0, 0, 0x0f, 0x00, 0x00, 0x0b, 0x00, 0x00]); // 16x12
    subchunks.push(buildWebpSubchunk('VP8X', vp8x));
  }

  if (hasIcc) {
    subchunks.push(buildWebpSubchunk('ICCP', new Uint8Array([0x00, 0x01, 0x02, 0x03])));
  }

  subchunks.push(buildWebpSubchunk('VP8L', vp8lPayload));

  if (options?.exifTiff) {
    subchunks.push(buildWebpSubchunk('EXIF', options.exifTiff));
  }

  if (options?.xmpXml) {
    const xmlBytes = encodeAsciiZ(options.xmpXml);
    subchunks.push(buildWebpSubchunk('XMP ', xmlBytes));
  }

  const body = concatBuffers(subchunks);
  const header = new Uint8Array(12);
  header.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true);
  header.set([0x57, 0x45, 0x42, 0x50], 8); // "WEBP"
  return concatBuffers([header, body]);
}
