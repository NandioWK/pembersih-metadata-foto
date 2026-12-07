import { zipSync, type Zippable } from 'fflate';
import type { SupportedImageFormat } from '../core/types.ts';

export interface DownloadableCleanItem {
  readonly originalName: string;
  readonly format: SupportedImageFormat;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

const FORMAT_EXTENSION: Readonly<Record<SupportedImageFormat, string>> = {
  jpeg: '.jpg',
  png: '.png',
  webp: '.webp',
};

export function buildCleanFileName(originalName: string, format: SupportedImageFormat): string {
  const lastDot = originalName.lastIndexOf('.');
  const rawStem = lastDot > 0 ? originalName.slice(0, lastDot) : originalName;
  const safeStem = rawStem.replace(/[^\w\-(). ]+/g, '_').trim() || 'foto';
  const cleanStem = safeStem.endsWith('-bersih') ? safeStem : `${safeStem}-bersih`;
  return `${cleanStem}${FORMAT_EXTENSION[format]}`;
}

export function triggerBrowserDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  // Revoke asynchronously after download dispatch to free blob memory
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 2000);
}

export function downloadSingleCleanFile(item: DownloadableCleanItem): void {
  const outName = buildCleanFileName(item.originalName, item.format);
  const copy = new Uint8Array(item.bytes.byteLength);
  copy.set(item.bytes);
  const blob = new Blob([copy], { type: item.mimeType });
  triggerBrowserDownload(blob, outName);
}

/**
 * Mengemas seluruh foto yang sudah bersih ke dalam satu arsip ZIP secara lokal
 * menggunakan fflate (level 0 / STORE karena JPEG/PNG/WebP sudah terkompresi).
 */
export function buildZipArchiveBytes(items: readonly DownloadableCleanItem[]): Uint8Array {
  const entries: Zippable = {};
  const usedNames = new Map<string, number>();

  for (const item of items) {
    const baseName = buildCleanFileName(item.originalName, item.format);
    const count = usedNames.get(baseName) ?? 0;
    usedNames.set(baseName, count + 1);

    let uniqueName = baseName;
    if (count > 0) {
      const dotIdx = baseName.lastIndexOf('.');
      uniqueName =
        dotIdx > 0
          ? `${baseName.slice(0, dotIdx)}-${count + 1}${baseName.slice(dotIdx)}`
          : `${baseName}-${count + 1}`;
    }

    entries[uniqueName] = [item.bytes, { level: 0 }];
  }

  return zipSync(entries, { level: 0 });
}

export function downloadAllAsZip(
  items: readonly DownloadableCleanItem[],
  archiveName = 'foto-bersih-tanpa-metadata.zip'
): void {
  if (items.length === 0) return;
  const zipBytes = buildZipArchiveBytes(items);
  const copy = new Uint8Array(zipBytes.byteLength);
  copy.set(zipBytes);
  const blob = new Blob([copy], { type: 'application/zip' });
  triggerBrowserDownload(blob, archiveName);
}
