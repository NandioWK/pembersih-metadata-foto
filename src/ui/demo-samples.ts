/**
 * Pembuat sampel biner foto lokal di memori browser (0 request jaringan)
 * agar pengguna dapat langsung menguji alur inspeksi EXIF/GPS, gambar bersih, dan file rusak.
 */

function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    crc ^= data[i];
    for (let bit = 0; bit < 8; bit++) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, payload.byteLength, false);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(payload, 8);
  const crc = computeCrc32(out.subarray(4, 8 + payload.byteLength));
  view.setUint32(8 + payload.byteLength, crc, false);
  return out;
}

function computeAdler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.byteLength; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Membangun PNG RGB 8x8 piksel murni tanpa chunk metadata apa pun (meniru screenshot bersih).
 */
export function buildCleanSamplePngBytes(): Uint8Array {
  const width = 8;
  const height = 8;
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth 8
  ihdr[9] = 2; // truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Raw scanlines: each row starts with filter byte 0x00 followed by 8 * 3 RGB bytes
  const rawScanlines = new Uint8Array(height * (1 + width * 3));
  let pos = 0;
  for (let y = 0; y < height; y++) {
    rawScanlines[pos++] = 0x00; // Filter None
    for (let x = 0; x < width; x++) {
      rawScanlines[pos++] = 24 + x * 18; // R
      rawScanlines[pos++] = 96 + y * 14; // G
      rawScanlines[pos++] = 198; // B (sapphire tint)
    }
  }

  // Wrap rawScanlines inside a valid zlib uncompressed block (CMF=0x78, FLG=0x01, BFINAL=1/BTYPE=00)
  const rawLen = rawScanlines.byteLength;
  const nlen = (~rawLen) & 0xffff;
  const zlibData = new Uint8Array(2 + 5 + rawLen + 4);
  zlibData[0] = 0x78;
  zlibData[1] = 0x01;
  zlibData[2] = 0x01; // final stored block
  zlibData[3] = rawLen & 0xff;
  zlibData[4] = (rawLen >>> 8) & 0xff;
  zlibData[5] = nlen & 0xff;
  zlibData[6] = (nlen >>> 8) & 0xff;
  zlibData.set(rawScanlines, 7);
  const adler = computeAdler32(rawScanlines);
  new DataView(zlibData.buffer).setUint32(7 + rawLen, adler, false);

  const chunks = [
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', zlibData),
    makePngChunk('IEND', new Uint8Array(0)),
  ];

  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function asciiNullTerminated(text: string): Uint8Array {
  const out = new Uint8Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    out[i] = text.charCodeAt(i) & 0x7f;
  }
  out[text.length] = 0x00;
  return out;
}

/**
 * Membangun payload APP1 EXIF lengkap (Little-Endian "II") berisi GPS Monas Jakarta,
 * informasi perangkat kamera, waktu asli, dan Orientation = 6.
 */
function buildSampleExifApp1Segment(): Uint8Array {
  const buf = new Uint8Array(512);
  const view = new DataView(buf.buffer);
  const le = true;

  // "Exif\0\0" at 0..5, TIFF header starts at byte 6
  const exifPrefix = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
  buf.set(exifPrefix, 0);

  const tiffBase = 6;
  // TIFF header (8 bytes at tiffOffset 0..7): "II", 0x002A, IFD0 offset = 8
  buf[tiffBase + 0] = 0x49;
  buf[tiffBase + 1] = 0x49;
  view.setUint16(tiffBase + 2, 0x002a, le);
  view.setUint32(tiffBase + 4, 8, le);

  let dataPoolOffset = 220; // Relative to tiffBase

  const writePoolBytes = (data: Uint8Array): number => {
    const rel = dataPoolOffset;
    buf.set(data, tiffBase + rel);
    dataPoolOffset += data.byteLength + (data.byteLength & 1);
    return rel;
  };

  const writePoolRationals = (pairs: readonly [number, number][]): number => {
    const rel = dataPoolOffset;
    for (let i = 0; i < pairs.length; i++) {
      view.setUint32(tiffBase + rel + i * 8, pairs[i][0], le);
      view.setUint32(tiffBase + rel + i * 8 + 4, pairs[i][1], le);
    }
    dataPoolOffset += pairs.length * 8;
    return rel;
  };

  const makeStr = asciiNullTerminated('Sony Corporation');
  const modelStr = asciiNullTerminated('ILCE-7M4 (Alpha 7 IV)');
  const softwareStr = asciiNullTerminated('Firmware v3.01');
  const modifyDateStr = asciiNullTerminated('2026:11:24 16:42:10');
  const artistStr = asciiNullTerminated('Raka Pratama');

  const writeEntry = (
    ifdRelStart: number,
    idx: number,
    tag: number,
    type: number,
    count: number,
    inlineOrOffset: number,
    isInlineShort = false
  ): void => {
    const pos = tiffBase + ifdRelStart + 2 + idx * 12;
    view.setUint16(pos, tag, le);
    view.setUint16(pos + 2, type, le);
    view.setUint32(pos + 4, count, le);
    if (isInlineShort) {
      view.setUint16(pos + 8, inlineOrOffset, le);
    } else {
      view.setUint32(pos + 8, inlineOrOffset, le);
    }
  };

  writeEntry(8, 0, 0x010f, 2, makeStr.byteLength, writePoolBytes(makeStr));
  writeEntry(8, 1, 0x0110, 2, modelStr.byteLength, writePoolBytes(modelStr));
  writeEntry(8, 2, 0x0112, 3, 1, 6, true); // Orientation = 6 (Putar 90 CW)
  writeEntry(8, 3, 0x0131, 2, softwareStr.byteLength, writePoolBytes(softwareStr));
  writeEntry(8, 4, 0x0132, 2, modifyDateStr.byteLength, writePoolBytes(modifyDateStr));
  writeEntry(8, 5, 0x013b, 2, artistStr.byteLength, writePoolBytes(artistStr));

  const actualIfd0Count = 8;
  const actualExifSubIfdRel = 110; // 8 + 2 + 8*12 + 4 = 110
  const actualGpsIfdRel = 164; // 110 + 2 + 4*12 + 4 = 164
  view.setUint16(tiffBase + 8, actualIfd0Count, le);
  writeEntry(8, 6, 0x8769, 4, 1, actualExifSubIfdRel);
  writeEntry(8, 7, 0x8825, 4, 1, actualGpsIfdRel);
  view.setUint32(tiffBase + 8 + 2 + actualIfd0Count * 12, 0, le);

  // Exif SubIFD at actualExifSubIfdRel: 4 entries
  const dtOrigStr = asciiNullTerminated('2026:11:24 16:40:05');
  const lensModelStr = asciiNullTerminated('FE 35mm F1.4 GM');
  const serialStr = asciiNullTerminated('SN-4491827');
  view.setUint16(tiffBase + actualExifSubIfdRel, 4, le);
  writeEntry(
    actualExifSubIfdRel,
    0,
    0x8827,
    3,
    1,
    400,
    true // ISO 400
  );
  writeEntry(
    actualExifSubIfdRel,
    1,
    0x9003,
    2,
    dtOrigStr.byteLength,
    writePoolBytes(dtOrigStr)
  );
  writeEntry(
    actualExifSubIfdRel,
    2,
    0xa431,
    2,
    serialStr.byteLength,
    writePoolBytes(serialStr)
  );
  writeEntry(
    actualExifSubIfdRel,
    3,
    0xa434,
    2,
    lensModelStr.byteLength,
    writePoolBytes(lensModelStr)
  );
  view.setUint32(tiffBase + actualExifSubIfdRel + 2 + 4 * 12, 0, le);

  // GPS IFD at actualGpsIfdRel: 4 entries (-6.175392, 106.827153 — Monas, Jakarta Pusat)
  // 6 deg, 10 min, 31.41 sec S; 106 deg, 49 min, 37.75 sec E
  view.setUint16(tiffBase + actualGpsIfdRel, 4, le);

  // Tag 0x0001 GPSLatitudeRef = "S\0" (2 bytes inline at pos+8)
  const gpsEntry0Pos = tiffBase + actualGpsIfdRel + 2;
  view.setUint16(gpsEntry0Pos, 0x0001, le);
  view.setUint16(gpsEntry0Pos + 2, 2, le);
  view.setUint32(gpsEntry0Pos + 4, 2, le);
  buf[gpsEntry0Pos + 8] = 0x53; // 'S'
  buf[gpsEntry0Pos + 9] = 0x00;

  writeEntry(
    actualGpsIfdRel,
    1,
    0x0002,
    5,
    3,
    writePoolRationals([
      [6, 1],
      [10, 1],
      [3141, 100],
    ])
  );

  const gpsEntry2Pos = tiffBase + actualGpsIfdRel + 2 + 2 * 12;
  view.setUint16(gpsEntry2Pos, 0x0003, le);
  view.setUint16(gpsEntry2Pos + 2, 2, le);
  view.setUint32(gpsEntry2Pos + 4, 2, le);
  buf[gpsEntry2Pos + 8] = 0x45; // 'E'
  buf[gpsEntry2Pos + 9] = 0x00;

  writeEntry(
    actualGpsIfdRel,
    3,
    0x0004,
    5,
    3,
    writePoolRationals([
      [106, 1],
      [49, 1],
      [3775, 100],
    ])
  );
  view.setUint32(tiffBase + actualGpsIfdRel + 2 + 4 * 12, 0, le);

  const payloadLen = tiffBase + dataPoolOffset;
  const segLen = payloadLen + 2;
  const seg = new Uint8Array(2 + segLen);
  seg[0] = 0xff;
  seg[1] = 0xe1;
  seg[2] = (segLen >>> 8) & 0xff;
  seg[3] = segLen & 0xff;
  seg.set(buf.subarray(0, payloadLen), 4);
  return seg;
}

/**
 * Membangun file JPEG baseline 8x8 yang valid & dapat dirender browser, lengkap dengan EXIF + GPS + COM.
 */
export function buildSampleJpegWithGpsBytes(): Uint8Array {
  const soi = new Uint8Array([0xff, 0xd8]);
  const jfif = new Uint8Array([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const app1Exif = buildSampleExifApp1Segment();

  const commentStr = 'Foto pribadi diambil dekat rumah';
  const comSeg = new Uint8Array(4 + commentStr.length);
  comSeg[0] = 0xff;
  comSeg[1] = 0xfe;
  const comLen = 2 + commentStr.length;
  comSeg[2] = (comLen >>> 8) & 0xff;
  comSeg[3] = comLen & 0xff;
  for (let i = 0; i < commentStr.length; i++) {
    comSeg[4 + i] = commentStr.charCodeAt(i);
  }

  // Standard 8-bit DQT table 0 (64 entries = 16)
  const dqt = new Uint8Array(69);
  dqt[0] = 0xff;
  dqt[1] = 0xdb;
  dqt[2] = 0x00;
  dqt[3] = 0x43;
  dqt[4] = 0x00;
  dqt.fill(0x10, 5);

  // SOF0: 8x8 grayscale baseline
  const sof0 = new Uint8Array([
    0xff, 0xc0, 0x00, 0x0b,
    0x08, 0x00, 0x08, 0x00, 0x08,
    0x01, 0x01, 0x11, 0x00,
  ]);

  // Minimal valid DC & AC Huffman tables
  const dhtDc = new Uint8Array([
    0xff, 0xc4, 0x00, 0x14, 0x00,
    0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x00,
  ]);
  const dhtAc = new Uint8Array([
    0xff, 0xc4, 0x00, 0x14, 0x10,
    0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x00,
  ]);

  // SOS + 1-byte valid MCU bitstream + EOI
  const sosAndScan = new Uint8Array([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x3f,
    0xff, 0xd9,
  ]);

  const parts = [soi, jfif, app1Exif, comSeg, dqt, sof0, dhtDc, dhtAc, sosAndScan];
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

export function createDemoSampleFiles(): File[] {
  const jpegBytes = buildSampleJpegWithGpsBytes();
  const pngBytes = buildCleanSamplePngBytes();

  const jpegCopy = new Uint8Array(jpegBytes.byteLength);
  jpegCopy.set(jpegBytes);

  const pngCopy = new Uint8Array(pngBytes.byteLength);
  pngCopy.set(pngBytes);

  return [
    new File([jpegCopy], 'potret-monas-jakarta.jpg', { type: 'image/jpeg' }),
    new File([pngCopy], 'tangkapan-layar-bersih.png', { type: 'image/png' }),
  ];
}

export function createCorruptedDemoFile(): File {
  const fakePdf = '%PDF-1.7\n% Dokumen PDF yang diganti namanya menjadi .jpg\n%%EOF';
  const bytes = new Uint8Array(fakePdf.length);
  for (let i = 0; i < fakePdf.length; i++) {
    bytes[i] = fakePdf.charCodeAt(i);
  }
  return new File([bytes], 'tagihan-palsu.jpg', { type: 'image/jpeg' });
}
