import type { MetadataError } from '../core/errors.ts';
import type {
  CategorizedMetadata,
  InspectionResult,
  MetadataCategoryKey,
  MetadataEntry,
} from '../core/types.ts';
import {
  MetadataWorkerClient,
  type CleanWorkerOutput,
  type QueueStatusSnapshot,
} from '../worker/client.ts';
import { createCorruptedDemoFile, createDemoSampleFiles } from './demo-samples.ts';
import {
  downloadAllAsZip,
  downloadSingleCleanFile,
  type DownloadableCleanItem,
} from './zip-download.ts';

type FileItemStatus = 'inspecting' | 'inspected' | 'cleaning' | 'cleaned' | 'error';

interface FileQueueItem {
  readonly id: string;
  readonly originalFile: File;
  previewUrl: string | null;
  status: FileItemStatus;
  progressPercent: number;
  progressLabel: string;
  preserveOrientation: boolean;
  inspection: InspectionResult | null;
  cleanOutput: CleanWorkerOutput | null;
  cleanedBytes: Uint8Array | null;
  error: MetadataError | null;
  copiedGpsNotice: boolean;
}

const ERROR_TITLES: Readonly<Record<MetadataError['kind'], string>> = {
  UNSUPPORTED_FORMAT: 'Format File Tidak Didukung',
  CORRUPTED_IMAGE: 'Struktur File Gambar Rusak / Terpotong',
  MALFORMED_EXIF: 'Segmen Metadata EXIF/TIFF Rusak',
  PROCESSING_ERROR: 'Kesalahan Pemrosesan Buffer Lokal',
};

const CATEGORY_META: readonly {
  readonly key: MetadataCategoryKey;
  readonly title: string;
  readonly emptyLabel: string;
}[] = [
  {
    key: 'gps',
    title: 'Lokasi (GPS)',
    emptyLabel: 'Tidak ada koordinat lokasi GPS',
  },
  {
    key: 'device',
    title: 'Perangkat & Kamera',
    emptyLabel: 'Tidak ada identitas kamera/lensa',
  },
  {
    key: 'datetime',
    title: 'Waktu Pemotretan',
    emptyLabel: 'Tidak ada catatan waktu tersembunyi',
  },
  {
    key: 'other',
    title: 'Lainnya (XMP / IPTC / Orientasi / Komentar)',
    emptyLabel: 'Tidak ada atribut tambahan',
  },
];

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function mountApp(root: HTMLElement): void {
  const workerClient = new MetadataWorkerClient();
  const items: FileQueueItem[] = [];
  let itemSeq = 0;
  let queueSnapshot: QueueStatusSnapshot = {
    pendingCount: 0,
    activeJobId: null,
    completedInBatch: 0,
    totalInBatch: 0,
  };

  root.innerHTML = `
    <div class="page-shell">
      <header class="site-header">
        <div class="brand-row">
          <div class="brand-mark" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="8"></circle>
              <line x1="4.93" y1="19.07" x2="19.07" y2="4.93"></line>
            </svg>
          </div>
          <h1 class="site-title">Pembersih Metadata Foto</h1>
        </div>
        <p class="site-lead">
          Inspeksi dan hapus metadata tersembunyi (koordinat GPS, nomor seri perangkat, waktu pemotretan, XMP/IPTC) secara lossless langsung di level byte tanpa merusak kualitas piksel asli JPEG.
        </p>
        <div class="privacy-ledger" role="note" aria-label="Jaminan Privasi Lokal">
          <span class="privacy-ledger-icon" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
              <polyline points="9 12 11 14 15 10"></polyline>
            </svg>
          </span>
          <p class="privacy-ledger-text">
            <strong>Jaminan Privasi 100% Lokal di Perangkat Anda:</strong>
            Seluruh pembacaan byte, penghapusan EXIF/GPS, dan pengemasan ZIP berjalan di Web Worker browser lokal. Tidak ada satu byte pun foto, koordinat lokasi, atau analitik yang dikirim keluar perangkat (dilindungi kebijakan <code>connect-src 'none'</code>).
          </p>
        </div>
      </header>

      <main>
        <section class="dropzone-section" aria-label="Unggah Foto">
          <div
            class="dropzone"
            id="dropzone"
            tabindex="0"
            role="button"
            aria-label="Klik atau tarik dan lepas file foto JPEG, PNG, atau WebP untuk diperiksa"
          >
            <input
              type="file"
              id="file-input"
              class="dropzone-file-input"
              accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
              multiple
            />
            <div class="dropzone-icon" aria-hidden="true">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                <polyline points="17 8 12 3 7 8"></polyline>
                <line x1="12" y1="3" x2="12" y2="15"></line>
              </svg>
            </div>
            <h2 class="dropzone-heading">Pilih foto atau tarik &amp; lepas ke kotak ini</h2>
            <p class="dropzone-sub">
              Mendukung banyak foto sekaligus (termasuk foto ukuran besar &ge; 20 MB). Deteksi format dilakukan langsung dari byte header asli, bukan nama ekstensi file.
            </p>
            <div class="format-pills" aria-hidden="true">
              <span class="format-pill">JPEG (0xFFD8 · Lossless Slice)</span>
              <span class="format-pill">PNG (eXIf / tEXt / iTXt)</span>
              <span class="format-pill">WebP (RIFF EXIF / XMP)</span>
            </div>
          </div>

          <div class="sample-bar">
            <span class="sample-bar-label">Ingin langsung mencoba tanpa memilih file pribadi?</span>
            <div class="sample-bar-actions">
              <button type="button" class="btn btn-secondary btn-sm" id="btn-load-samples">
                Muat Sampel Uji (GPS &amp; Gambar Bersih)
              </button>
              <button type="button" class="btn btn-ghost btn-sm" id="btn-load-corrupt">
                Uji File Palsu/Rusak
              </button>
            </div>
          </div>
        </section>

        <section id="batch-container" aria-live="polite"></section>
        <section id="cards-container" class="cards-list" aria-label="Daftar Hasil Inspeksi Foto"></section>

        <section class="faq-section" aria-label="Pertanyaan Umum">
          <h2 class="faq-heading">Pertanyaan Umum</h2>
          <div class="faq-list">
            <details class="faq-item">
              <summary>Apakah foto yang saya pilih dikirim ke server?</summary>
              <p>
                Tidak. Seluruh pembacaan byte EXIF, deteksi koordinat GPS, pembersihan metadata, dan pengemasan ZIP berjalan 100% lokal di browser perangkat Anda menggunakan Web Worker dan dilindungi kebijakan <code>connect-src 'none'</code>.
              </p>
            </details>
            <details class="faq-item">
              <summary>Apakah kualitas foto JPEG berkurang setelah metadata dihapus?</summary>
              <p>
                Tidak sama sekali. Pembersihan JPEG dilakukan dengan memotong segmen byte metadata secara langsung tanpa re-encode Canvas sehingga stream piksel <code>SOS</code> hingga <code>EOI</code> tetap 100% bit-identik dengan foto asli.
              </p>
            </details>
            <details class="faq-item">
              <summary>Metadata apa saja yang diperiksa dan dihapus?</summary>
              <p>
                Koordinat lokasi GPS, merek &amp; model HP/kamera, lensa, nomor seri, waktu pemotretan, Adobe XMP, IPTC/Photoshop, komentar JPEG, serta chunk metadata PNG (<code>eXIf</code>, <code>tEXt</code>, <code>zTXt</code>, <code>iTXt</code>, <code>tIME</code>) dan WebP (<code>EXIF</code>, <code>XMP</code>).
              </p>
            </details>
          </div>
        </section>
      </main>

      <footer class="site-footer">
        <span>Pemroses Biner Murni (ArrayBuffer &amp; DataView · Tanpa Server · Tanpa Pelacak)</span>
        <span>Stream Piksel JPEG SOS (0xFFDA) hingga EOI (0xFFD9) Dipertahankan 100% Bit-Identik</span>
      </footer>
      <div id="toast-pill" class="toast-pill" role="status" aria-live="polite"></div>
    </div>
  `;

  const dropzone = root.querySelector<HTMLElement>('#dropzone')!;
  const fileInput = root.querySelector<HTMLInputElement>('#file-input')!;
  const btnLoadSamples = root.querySelector<HTMLButtonElement>('#btn-load-samples')!;
  const btnLoadCorrupt = root.querySelector<HTMLButtonElement>('#btn-load-corrupt')!;
  const batchContainer = root.querySelector<HTMLElement>('#batch-container')!;
  const cardsContainer = root.querySelector<HTMLElement>('#cards-container')!;
  const toastEl = root.querySelector<HTMLElement>('#toast-pill')!;
  let toastTimer: number | null = null;

  function showToast(message: string): void {
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    if (toastTimer !== null) {
      window.clearTimeout(toastTimer);
    }
    toastTimer = window.setTimeout(() => {
      toastEl.classList.remove('is-visible');
      toastTimer = null;
    }, 2600);
  }

  workerClient.onQueueStatusChange((snapshot) => {
    queueSnapshot = snapshot;
    renderBatchToolbar();
  });

  function revokeItemUrl(item: FileQueueItem): void {
    if (item.previewUrl !== null) {
      URL.revokeObjectURL(item.previewUrl);
      item.previewUrl = null;
    }
  }

  async function addFiles(fileList: Iterable<File>): Promise<void> {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const createdItems: FileQueueItem[] = [];
    for (const file of incoming) {
      const id = `item-${++itemSeq}`;
      const newItem: FileQueueItem = {
        id,
        originalFile: file,
        previewUrl: null,
        status: 'inspecting',
        progressPercent: 5,
        progressLabel: 'Menunggu giliran antrean…',
        preserveOrientation: false,
        inspection: null,
        cleanOutput: null,
        cleanedBytes: null,
        error: null,
        copiedGpsNotice: false,
      };
      items.unshift(newItem);
      createdItems.push(newItem);
    }

    renderAll();

    for (const item of createdItems) {
      void inspectSingleItem(item);
    }
  }

  async function inspectSingleItem(item: FileQueueItem): Promise<void> {
    try {
      const result = await workerClient.enqueueInspect(
        item.originalFile,
        (percent, stageLabel) => {
          item.progressPercent = percent;
          item.progressLabel = stageLabel;
          updateSingleCardDom(item);
        }
      );

      // Only create preview ObjectURL AFTER magic bytes verified it as a genuine image
      item.previewUrl = URL.createObjectURL(
        new Blob([await item.originalFile.arrayBuffer()], { type: result.mimeType })
      );
      item.inspection = result;
      item.status = 'inspected';
      item.error = null;
    } catch (err: unknown) {
      item.status = 'error';
      item.error = err as MetadataError;
      revokeItemUrl(item);
    }

    renderBatchToolbar();
    updateSingleCardDom(item);
  }

  async function cleanSingleItem(item: FileQueueItem): Promise<void> {
    if (item.status === 'inspecting' || item.status === 'cleaning' || !item.inspection) {
      return;
    }

    item.status = 'cleaning';
    item.progressPercent = 10;
    item.progressLabel = 'Menyiapkan pembersihan segmen byte…';
    renderBatchToolbar();
    updateSingleCardDom(item);

    try {
      const output = await workerClient.enqueueClean(item.originalFile, {
        preserveOrientation: item.preserveOrientation,
        onProgress: (percent, stageLabel) => {
          item.progressPercent = percent;
          item.progressLabel = stageLabel;
          updateSingleCardDom(item);
        },
      });

      const cleanedBytes = new Uint8Array(output.cleanedBuffer);
      item.cleanOutput = output;
      item.cleanedBytes = cleanedBytes;
      item.status = 'cleaned';

      // Refresh preview URL to point to the cleaned image bytes
      revokeItemUrl(item);
      const previewCopy = new Uint8Array(cleanedBytes.byteLength);
      previewCopy.set(cleanedBytes);
      item.previewUrl = URL.createObjectURL(
        new Blob([previewCopy], { type: output.mimeType })
      );
      showToast(
        output.afterInspection.totalFields === 0
          ? `${item.originalFile.name} bersih (0 metadata tersisa)`
          : `${item.originalFile.name} dibersihkan (orientasi dipertahankan)`
      );
    } catch (err: unknown) {
      item.status = 'error';
      item.error = err as MetadataError;
    }

    renderBatchToolbar();
    updateSingleCardDom(item);
  }

  async function cleanAllDirtyItems(): Promise<void> {
    const targets = items.filter(
      (it) => it.status === 'inspected' && it.inspection !== null && it.inspection.hasMetadata
    );
    await Promise.all(targets.map((it) => cleanSingleItem(it)));
  }

  async function collectDownloadableCleanItems(): Promise<DownloadableCleanItem[]> {
    const ready: DownloadableCleanItem[] = [];
    for (const item of items) {
      if (item.status === 'cleaned' && item.cleanedBytes && item.cleanOutput) {
        ready.push({
          originalName: item.originalFile.name,
          format: item.cleanOutput.format,
          mimeType: item.cleanOutput.mimeType,
          bytes: item.cleanedBytes,
        });
      } else if (
        item.status === 'inspected' &&
        item.inspection !== null &&
        !item.inspection.hasMetadata
      ) {
        // Photo was already 100% free of metadata from the start
        const rawBytes = new Uint8Array(await item.originalFile.arrayBuffer());
        ready.push({
          originalName: item.originalFile.name,
          format: item.inspection.format,
          mimeType: item.inspection.mimeType,
          bytes: rawBytes,
        });
      }
    }
    return ready;
  }

  function removeItemById(id: string): void {
    const idx = items.findIndex((it) => it.id === id);
    if (idx === -1) return;
    revokeItemUrl(items[idx]);
    items.splice(idx, 1);
    renderAll();
  }

  function clearAllItems(): void {
    for (const it of items) {
      revokeItemUrl(it);
    }
    items.length = 0;
    renderAll();
  }

  function renderCategoryBoxesHtml(categories: CategorizedMetadata): string {
    return `
      <div class="categories-grid">
        ${CATEGORY_META.map((cat) => {
          const list: readonly MetadataEntry[] = categories[cat.key];
          const isGps = cat.key === 'gps' && list.length > 0;
          return `
            <div class="category-box ${isGps ? 'has-gps-items' : ''}">
              <div class="category-header">
                <h4 class="category-name">${escapeHtml(cat.title)}</h4>
                <span class="category-count">${list.length} field</span>
              </div>
              ${
                list.length === 0
                  ? `<p class="category-empty">${escapeHtml(cat.emptyLabel)}</p>`
                  : `<ul class="meta-list">
                      ${list
                        .map(
                          (entry) => `
                            <li class="meta-item">
                              <span class="meta-item-label">
                                ${escapeHtml(entry.label)}${
                                  entry.tagHex ? ` (${escapeHtml(entry.tagHex)})` : ''
                                }
                              </span>
                              <span class="meta-item-value">${escapeHtml(entry.value)}</span>
                            </li>
                          `
                        )
                        .join('')}
                    </ul>`
              }
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  function buildCardInnerHtml(item: FileQueueItem): string {
    const insp = item.inspection;
    const clean = item.cleanOutput;

    let badgeClass = 'working';
    let badgeText = 'Memeriksa Byte…';
    if (item.status === 'cleaning') {
      badgeClass = 'working';
      badgeText = 'Membersihkan…';
    } else if (item.status === 'error') {
      badgeClass = 'error';
      badgeText = 'Gagal Diproses';
    } else if (item.status === 'cleaned' && clean) {
      badgeClass = 'clean';
      badgeText =
        clean.afterInspection.totalFields === 0
          ? 'Bersih Terverifikasi (0 Metadata)'
          : 'Dibersihkan (Orientasi Dipertahankan)';
    } else if (insp) {
      if (insp.hasGps) {
        badgeClass = 'gps';
        badgeText = `Lokasi GPS Terdeteksi (${insp.totalFields} Field)`;
      } else if (insp.hasMetadata) {
        badgeClass = 'meta';
        badgeText = `${insp.totalFields} Metadata Terdeteksi`;
      } else {
        badgeClass = 'clean';
        badgeText = 'Sudah Bersih';
      }
    }

    const techParts: string[] = [];
    if (insp) {
      techParts.push(`${insp.format.toUpperCase()} · ${insp.magicSignature}`);
      if (insp.dimensions) {
        techParts.push(`${insp.dimensions.width} × ${insp.dimensions.height} px`);
      }
      techParts.push(formatByteSize(insp.byteLength));
      if (insp.detectedContainers.length > 0 && item.status !== 'cleaned') {
        techParts.push(insp.detectedContainers.join(', '));
      }
    } else {
      techParts.push(formatByteSize(item.originalFile.size));
    }

    const thumbContent = item.previewUrl
      ? `<img src="${escapeHtml(item.previewUrl)}" alt="Pratinjau ${escapeHtml(item.originalFile.name)}" />`
      : `<span>${item.status === 'error' ? 'ERR' : 'BYTE'}</span>`;

    let bodyHtml = '';

    if (item.status === 'inspecting' || item.status === 'cleaning') {
      bodyHtml += `
        <div>
          <div class="queue-progress-label">
            <span>${escapeHtml(item.progressLabel)}</span>
            <span>${item.progressPercent}%</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width: ${item.progressPercent}%"></div>
          </div>
        </div>
      `;
    }

    if (item.status === 'error' && item.error) {
      const title = ERROR_TITLES[item.error.kind] ?? 'Gagal Memproses File';
      bodyHtml += `
        <div class="error-banner" role="alert">
          <h3 class="error-banner-title">${escapeHtml(title)}</h3>
          <p class="error-banner-msg">${escapeHtml(item.error.message)}</p>
          ${
            item.error.technicalDetail
              ? `<div class="error-tech-detail">Detail diagnostik: ${escapeHtml(item.error.technicalDetail)}</div>`
              : ''
          }
        </div>
      `;
    }

    if (insp && item.status !== 'error') {
      // 1. GPS Warning Banner (shown prominently when uncleaned photo contains GPS)
      if (insp.hasGps && item.status !== 'cleaned') {
        const coords = insp.gpsCoordinates;
        bodyHtml += `
          <div class="gps-warning-banner" role="alert">
            <div class="gps-warning-header">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex-shrink:0;margin-top:2px;">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path>
                <line x1="12" y1="9" x2="12" y2="13"></line>
                <line x1="12" y1="17" x2="12.01" y2="17"></line>
              </svg>
              <div>
                <h3 class="gps-warning-title">Peringatan Privasi: Koordinat Lokasi Fisik Terdeteksi!</h3>
                <p class="gps-warning-desc">
                  Membagikan foto asli ini ke publik dapat mengungkap titik lokasi tepat tempat foto diambil. Bersihkan foto sebelum diunggah ke internet.
                </p>
              </div>
            </div>
            ${
              coords
                ? `
                  <div class="gps-coords-box">
                    <div class="gps-coords-lines">
                      <div><strong>Desimal:</strong> ${escapeHtml(coords.decimalText)}</div>
                      <div><strong>DMS:</strong> ${escapeHtml(coords.dmsText)}${
                        coords.altitudeMeters !== undefined
                          ? ` · ${coords.altitudeMeters} mdpl`
                          : ''
                      }</div>
                    </div>
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm"
                      data-action="copy-gps"
                      data-id="${escapeHtml(item.id)}"
                    >
                      ${item.copiedGpsNotice ? 'Tersalin!' : 'Salin Teks Koordinat'}
                    </button>
                  </div>
                `
                : ''
            }
            <p class="gps-zero-map-note">
              Proteksi Zero-Leak aktif: Koordinat ditampilkan murni sebagai teks lokal tanpa memuat peta eksternal (Google Maps / OpenStreetMap) agar lokasi Anda tidak terkirim ke server peta.
            </p>
          </div>
        `;
      }

      // 2. Photo already clean notice
      if (!insp.hasMetadata && item.status === 'inspected') {
        bodyHtml += `
          <div class="already-clean-banner">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex-shrink:0;margin-top:2px;">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
              <polyline points="22 4 12 14.01 9 11.01"></polyline>
            </svg>
            <div>
              <strong>Tidak ada metadata tersembunyi yang perlu dibersihkan</strong>
              <p>Pemeriksaan byte menunjukkan 0 segmen EXIF, GPS, XMP, IPTC, maupun komentar tersemat pada gambar ini.</p>
            </div>
          </div>
        `;
      }

      // 3. Before vs After Summary Ledger (when cleaned)
      if (item.status === 'cleaned' && clean) {
        const savedSign = clean.removedBytes >= 0 ? '-' : '+';
        const absDiff = Math.abs(clean.removedBytes);
        const pct =
          clean.originalByteLength > 0
            ? ((absDiff / clean.originalByteLength) * 100).toFixed(1)
            : '0.0';
        const integrityLabel =
          clean.format === 'jpeg'
            ? 'Bit-Identik (SOS..EOI Utuh)'
            : 'Lossless Chunk Strip';
        const integritySub =
          clean.format === 'jpeg'
            ? '0 re-encode piksel · Tanpa <canvas>'
            : `${clean.removedSegmentsCount} chunk metadata dihapus`;

        bodyHtml += `
          <div class="comparison-ledger">
            <h3 class="comparison-title">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12"></polyline>
              </svg>
              Ringkasan Sebelum vs Sesudah Pembersihan
            </h3>
            <div class="comparison-grid">
              <div class="comparison-cell">
                <div class="comparison-cell-label">Jumlah Field Metadata</div>
                <div class="comparison-cell-value">${insp.totalFields} ditemukan &rarr; ${clean.afterInspection.totalFields} tersisa</div>
                <div class="comparison-cell-sub">
                  ${
                    clean.afterInspection.totalFields === 0
                      ? 'Seluruh EXIF, GPS & atribut dihapus bersih'
                      : 'Hanya 1 tag rotasi layar (0 GPS / 0 identitas)'
                  }
                </div>
              </div>
              <div class="comparison-cell">
                <div class="comparison-cell-label">Ukuran Byte File</div>
                <div class="comparison-cell-value">${formatByteSize(clean.originalByteLength)} &rarr; ${formatByteSize(clean.cleanedByteLength)}</div>
                <div class="comparison-cell-sub">${savedSign}${absDiff.toLocaleString('id-ID')} byte (${savedSign}${pct}%)</div>
              </div>
              <div class="comparison-cell">
                <div class="comparison-cell-label">Integritas Piksel</div>
                <div class="comparison-cell-value">${escapeHtml(integrityLabel)}</div>
                <div class="comparison-cell-sub">${escapeHtml(integritySub)}</div>
              </div>
            </div>
          </div>
        `;
      }

      // 4. Metadata Categories Panel (expanded before clean, collapsible audit log after clean)
      if (item.status === 'cleaned') {
        bodyHtml += `
          <details class="removed-details">
            <summary>Lihat rincian metadata asli yang telah dihapus (${insp.totalFields} field)</summary>
            ${renderCategoryBoxesHtml(insp.categories)}
          </details>
        `;
      } else if (insp.hasMetadata) {
        bodyHtml += renderCategoryBoxesHtml(insp.categories);
      }

      // 5. Explicit EXIF Orientation > 1 trade-off & optional toggle (JPEG only)
      if (
        insp.format === 'jpeg' &&
        insp.exifOrientation !== null &&
        insp.exifOrientation > 1
      ) {
        const checkboxId = `orient-${item.id}`;
        bodyHtml += `
          <div class="orientation-option">
            <input
              type="checkbox"
              id="${escapeHtml(checkboxId)}"
              data-action="toggle-orientation"
              data-id="${escapeHtml(item.id)}"
              ${item.preserveOrientation ? 'checked' : ''}
              ${item.status === 'cleaning' ? 'disabled' : ''}
            />
            <label for="${escapeHtml(checkboxId)}">
              <strong>Catatan Orientasi EXIF (Kode ${insp.exifOrientation}):</strong>
              Karena piksel JPEG dipertahankan 100% asli tanpa re-encode, menghapus seluruh segmen <code>APP1</code> juga menghapus penanda putar layar. Centang opsi ini bila ingin menyisakan segmen <code>APP1</code> sintetis minimal (36 byte, hanya tag rotasi tanpa GPS/perangkat/waktu).
            </label>
          </div>
        `;
      }

      // 6. Card Actions Footer
      const iccNote = insp.hasIccProfile
        ? '<span class="icc-note">Profil warna ICC_PROFILE dipertahankan agar akurasi warna tetap terjaga.</span>'
        : '<span></span>';

      let buttonsHtml = '';
      if (item.status === 'inspected' && insp.hasMetadata) {
        buttonsHtml = `
          <button
            type="button"
            class="btn btn-primary"
            data-action="clean-one"
            data-id="${escapeHtml(item.id)}"
          >
            Bersihkan Metadata
          </button>
        `;
      } else if (item.status === 'cleaned' && clean) {
        const needsRecleanButton =
          (clean.preservedOrientation !== null) !== item.preserveOrientation;
        buttonsHtml = `
          ${
            needsRecleanButton
              ? `<button
                  type="button"
                  class="btn btn-secondary"
                  data-action="clean-one"
                  data-id="${escapeHtml(item.id)}"
                >
                  Terapkan Ulang Opsi Orientasi
                </button>`
              : ''
          }
          <button
            type="button"
            class="btn btn-success"
            data-action="download-one"
            data-id="${escapeHtml(item.id)}"
          >
            Unduh Foto Bersih
          </button>
        `;
      } else if (item.status === 'inspected' && !insp.hasMetadata) {
        buttonsHtml = `
          <button
            type="button"
            class="btn btn-secondary"
            data-action="download-original-clean"
            data-id="${escapeHtml(item.id)}"
          >
            Unduh Salinan Bersih
          </button>
        `;
      }

      if (buttonsHtml || insp.hasIccProfile) {
        bodyHtml += `
          <div class="card-actions">
            ${iccNote}
            <div class="card-actions-buttons">${buttonsHtml}</div>
          </div>
        `;
      }
    }

    return `
      <div class="card-header">
        <div class="thumb-box">${thumbContent}</div>
        <div class="card-title-group">
          <div class="card-filename-row">
            <h3 class="card-filename">${escapeHtml(item.originalFile.name)}</h3>
            <span class="status-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
          </div>
          <div class="card-tech-meta">
            ${techParts.map((p) => `<span>${escapeHtml(p)}</span>`).join('')}
          </div>
        </div>
        <button
          type="button"
          class="remove-card-btn"
          data-action="remove-one"
          data-id="${escapeHtml(item.id)}"
          aria-label="Hapus ${escapeHtml(item.originalFile.name)} dari daftar"
          title="Hapus dari daftar"
        >
          &times;
        </button>
      </div>
      <div class="card-body">${bodyHtml}</div>
    `;
  }

  function computeCardClasses(item: FileQueueItem): string {
    const cls = ['file-card'];
    if (item.status === 'error') {
      cls.push('is-error');
    } else if (item.status === 'cleaned') {
      cls.push('is-verified-clean');
    } else if (item.inspection?.hasGps) {
      cls.push('has-gps-alert');
    } else if (item.inspection && !item.inspection.hasMetadata) {
      cls.push('is-verified-clean');
    }
    return cls.join(' ');
  }

  function updateSingleCardDom(item: FileQueueItem): void {
    const existing = cardsContainer.querySelector<HTMLElement>(
      `[data-card-id="${CSS.escape(item.id)}"]`
    );
    if (!existing) {
      renderAll();
      return;
    }
    existing.className = computeCardClasses(item);
    existing.innerHTML = buildCardInnerHtml(item);
  }

  function renderBatchToolbar(): void {
    if (items.length === 0) {
      batchContainer.innerHTML = '';
      return;
    }

    const dirtyItems = items.filter(
      (it) => it.status === 'inspected' && it.inspection !== null && it.inspection.hasMetadata
    );
    const gpsLeakCount = items.filter(
      (it) => it.status === 'inspected' && it.inspection?.hasGps
    ).length;
    const downloadableCount = items.filter(
      (it) =>
        it.status === 'cleaned' ||
        (it.status === 'inspected' && it.inspection !== null && !it.inspection.hasMetadata)
    ).length;
    const isBusy = queueSnapshot.pendingCount > 0;
    const batchPct =
      queueSnapshot.totalInBatch > 0
        ? Math.min(
            100,
            Math.round((queueSnapshot.completedInBatch / queueSnapshot.totalInBatch) * 100)
          )
        : 0;

    batchContainer.innerHTML = `
      <div class="batch-toolbar">
        <div class="batch-toolbar-top">
          <div class="batch-stats">
            <span><span class="batch-stat-strong">${items.length}</span> file dalam daftar</span>
            ${
              gpsLeakCount > 0
                ? `<span class="batch-stat-gps">${gpsLeakCount} foto mengandung lokasi GPS</span>`
                : ''
            }
            <span><span class="batch-stat-strong">${downloadableCount}</span> siap diunduh bersih</span>
          </div>
          <div class="batch-actions">
            <button
              type="button"
              class="btn btn-primary"
              data-batch-action="clean-all"
              ${dirtyItems.length === 0 || isBusy ? 'disabled' : ''}
            >
              Bersihkan Semua (${dirtyItems.length})
            </button>
            <button
              type="button"
              class="btn btn-success"
              data-batch-action="download-zip"
              ${downloadableCount === 0 || isBusy ? 'disabled' : ''}
            >
              Unduh Semua (ZIP · ${downloadableCount})
            </button>
            <button
              type="button"
              class="btn btn-ghost"
              data-batch-action="clear-all"
              ${isBusy ? 'disabled' : ''}
            >
              Kosongkan
            </button>
          </div>
        </div>
        ${
          isBusy
            ? `
              <div class="queue-progress-wrap">
                <div class="queue-progress-label">
                  <span>Memproses antrean di Web Worker (${queueSnapshot.completedInBatch}/${queueSnapshot.totalInBatch} selesai)…</span>
                  <span>${batchPct}%</span>
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style="width: ${batchPct}%"></div>
                </div>
              </div>
            `
            : ''
        }
      </div>
    `;
  }

  function renderAll(): void {
    renderBatchToolbar();
    cardsContainer.innerHTML = items
      .map(
        (item) => `
          <article class="${computeCardClasses(item)}" data-card-id="${escapeHtml(item.id)}">
            ${buildCardInnerHtml(item)}
          </article>
        `
      )
      .join('');
  }

  // Event listeners: Dropzone click, keyboard, drag-and-drop
  dropzone.addEventListener('click', (event) => {
    if (event.target === fileInput) return;
    fileInput.click();
  });

  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      fileInput.click();
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      void addFiles(fileInput.files);
      fileInput.value = '';
    }
  });

  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-dragover');
  });

  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragover');
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      void addFiles(event.dataTransfer.files);
    }
  });

  // Allow dropping files anywhere on the page even after scrolling down
  window.addEventListener('dragover', (event) => {
    event.preventDefault();
  });
  window.addEventListener('drop', (event) => {
    if (dropzone.contains(event.target as Node)) return;
    event.preventDefault();
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      void addFiles(event.dataTransfer.files);
    }
  });

  // Demo buttons
  btnLoadSamples.addEventListener('click', () => {
    void addFiles(createDemoSampleFiles());
  });

  btnLoadCorrupt.addEventListener('click', () => {
    void addFiles([createCorruptedDemoFile()]);
  });

  // Batch toolbar delegation
  batchContainer.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-batch-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.batchAction;
    if (action === 'clean-all') {
      void cleanAllDirtyItems();
    } else if (action === 'download-zip') {
      void (async () => {
        const ready = await collectDownloadableCleanItems();
        downloadAllAsZip(ready);
        if (ready.length > 0) {
          showToast(`Arsip ZIP (${ready.length} foto bersih) mulai diunduh`);
        }
      })();
    } else if (action === 'clear-all') {
      clearAllItems();
    }
  });

  // Cards delegation
  cardsContainer.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    if (!id) return;

    const item = items.find((it) => it.id === id);
    if (!item) return;

    if (action === 'remove-one') {
      removeItemById(id);
    } else if (action === 'clean-one') {
      void cleanSingleItem(item);
    } else if (action === 'download-one') {
      if (item.cleanedBytes && item.cleanOutput) {
        downloadSingleCleanFile({
          originalName: item.originalFile.name,
          format: item.cleanOutput.format,
          mimeType: item.cleanOutput.mimeType,
          bytes: item.cleanedBytes,
        });
      }
    } else if (action === 'download-original-clean') {
      if (item.inspection) {
        const insp = item.inspection;
        void item.originalFile.arrayBuffer().then((buf) => {
          downloadSingleCleanFile({
            originalName: item.originalFile.name,
            format: insp.format,
            mimeType: insp.mimeType,
            bytes: new Uint8Array(buf),
          });
        });
      }
    } else if (action === 'copy-gps') {
      const coords = item.inspection?.gpsCoordinates;
      if (coords && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(coords.decimalText).then(() => {
          item.copiedGpsNotice = true;
          updateSingleCardDom(item);
          showToast('Koordinat GPS disalin sebagai teks');
          window.setTimeout(() => {
            item.copiedGpsNotice = false;
            updateSingleCardDom(item);
          }, 1800);
        });
      }
    }
  });

  cardsContainer.addEventListener('change', (event) => {
    const checkbox = event.target as HTMLInputElement;
    if (checkbox.dataset.action !== 'toggle-orientation') return;
    const id = checkbox.dataset.id;
    const item = items.find((it) => it.id === id);
    if (!item) return;
    item.preserveOrientation = checkbox.checked;
    updateSingleCardDom(item);
  });
}
