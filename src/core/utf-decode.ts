/**
 * Dekoder UTF-8 dan UTF-16 murni berbasis ES2022 (0 ketergantungan pada global DOM/WebWorker/Node).
 */
export function decodeUtf8Bytes(bytes: Uint8Array): string {
  const codePoints: number[] = [];
  let i = 0;
  const len = bytes.byteLength;

  while (i < len) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      codePoints.push(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < len) {
      const b1 = bytes[i++];
      if ((b1 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
        codePoints.push(cp >= 0x80 ? cp : 0xfffd);
      } else {
        codePoints.push(0xfffd);
      }
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < len) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80) {
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        codePoints.push(cp >= 0x800 && (cp < 0xd800 || cp > 0xdfff) ? cp : 0xfffd);
      } else {
        codePoints.push(0xfffd);
      }
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < len) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      if ((b1 & 0xc0) === 0x80 && (b2 & 0xc0) === 0x80 && (b3 & 0xc0) === 0x80) {
        const cp =
          ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        codePoints.push(cp >= 0x10000 && cp <= 0x10ffff ? cp : 0xfffd);
      } else {
        codePoints.push(0xfffd);
      }
    } else {
      codePoints.push(0xfffd);
    }
  }

  let out = '';
  const chunkSize = 2048;
  for (let offset = 0; offset < codePoints.length; offset += chunkSize) {
    out += String.fromCodePoint(...codePoints.slice(offset, offset + chunkSize));
  }
  return out;
}

export function decodeAsciiBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i] & 0x7f);
  }
  return out;
}

export function decodeUtf16Bytes(bytes: Uint8Array, bigEndian: boolean): string {
  const codeUnits: number[] = [];
  const pairEnd = bytes.byteLength - (bytes.byteLength % 2);
  for (let i = 0; i < pairEnd; i += 2) {
    const unit = bigEndian
      ? (bytes[i] << 8) | bytes[i + 1]
      : bytes[i] | (bytes[i + 1] << 8);
    if (unit !== 0) {
      codeUnits.push(unit);
    }
  }
  let out = '';
  const chunkSize = 2048;
  for (let offset = 0; offset < codeUnits.length; offset += chunkSize) {
    out += String.fromCharCode(...codeUnits.slice(offset, offset + chunkSize));
  }
  return out;
}
