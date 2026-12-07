# Pembersih Metadata Foto Client-Side (Byte-Level EXIF Inspector & Lossless Cleaner)

Aplikasi web statis **100% client-side** berbahasa Indonesia untuk menginspeksi dan menghapus metadata tersembunyi pada foto (**EXIF, koordinat lokasi GPS, nomor seri perangkat, waktu pemotretan, Adobe XMP, IPTC/Photoshop, dan komentar JPEG**) secara langsung di level byte tanpa server dan tanpa menurunkan kualitas piksel asli JPEG.

---

## Jaminan Privasi & Zero Network Leak

- **100% Eksekusi Lokal**: Seluruh pembacaan biner, ekstraksi koordinat GPS, pemotongan segmen metadata, dan pembuatan arsip `ZIP` berjalan di dalam **Dedicated Web Worker** di memori browser pengguna.
- **0 Byte Keluar Perangkat**: Tidak ada backend, API pelacak, analitik, font CDN eksternal, maupun pemuatan peta pihak ketiga.
- **Koordinat GPS Murni Teks**: Koordinat lokasi ditampilkan eksklusif sebagai teks desimal dan DMS disertai banner peringatan privasi — aplikasi **tidak pernah** memuat iframe atau tile Google Maps / OpenStreetMap agar titik lokasi foto tidak bocor melalui parameter URL jaringan.
- **Proteksi Content Security Policy (CSP)**: Build produksi menyematkan kebijakan `connect-src 'none'; child-src 'none'; form-action 'none'` langsung pada `dist/index.html` sehingga browser memblokir koneksi jaringan keluar secara struktural.

---

## Arsitektur Sistem

Kode sumber dipisahkan secara ketat ke dalam tiga lapisan satu arah:

```text
pembersih-metadata-foto/
├── index.html                  # Entry HTML + injeksi CSP Zero-Network-Leak
├── tsconfig.core.json          # Kompilator khusus src/core/ (murni ES2022, 0 DOM & 0 WebWorker)
├── tsconfig.worker.json        # Kompilator khusus Web Worker
├── tsconfig.json               # Kompilator UI, Worker Client, & Pengujian
├── vite.config.ts              # Konfigurasi build statis (base: './') & plugin CSP produksi
├── src/
│   ├── main.ts                 # Bootstrap aplikasi ke elemen #app
│   ├── core/                   # Domain murni level byte (0-dependency, bebas DOM & Worker)
│   │   ├── errors.ts           # Kelas & discriminated union error berbahasa Indonesia
│   │   ├── types.ts            # Kontrak tipe hasil inspeksi & opsi pembersihan
│   │   ├── utf-decode.ts       # Dekoder UTF-8 / UTF-16 / ASCII murni ES2022
│   │   ├── format.ts           # Validasi magic bytes (JPEG 0xFFD8, PNG 8-byte, RIFF WEBP)
│   │   ├── exif-tiff.ts        # Parser TIFF ("II" & "MM"), IFD0, Exif SubIFD, GPS IFD
│   │   ├── jpeg-parser.ts      # Penelusuran segmen SOI hingga SOS/EOI + padding 0xFF
│   │   ├── jpeg-cleaner.ts     # Lossless JPEG segment slicer (stream SOS..EOI bit-identik)
│   │   ├── raster-fallback.ts  # Inspeksi & pemotongan chunk PNG/WebP + opsi fallback non-JPEG
│   │   └── index.ts            # Facade inspectImage() & cleanImage()
│   ├── worker/                 # Pemrosesan latar belakang bebas blokir UI (60fps)
│   │   ├── protocol.ts         # Kontrak pesan ketat (inspect | clean | progress | done | error)
│   │   ├── metadata.worker.ts  # Antrean FIFO pekerja + pengiriman Transferable ArrayBuffer
│   │   └── client.ts           # Pengelola antrean di main thread & rehidrasi error
│   └── ui/                     # Antarmuka Vanilla TypeScript + CSS responsif (375px - 1440px)
│       ├── styles.css          # Desain responsif, fokus aksesibilitas, & reduced-motion
│       ├── app.ts              # State kartu foto, panel 4 kategori, ringkasan Sebelum/Sesudah
│       ├── zip-download.ts     # Pengemasan unduhan satuan & arsip ZIP lokal (fflate)
│       └── demo-samples.ts     # Generator sampel biner lokal di memori (0 request jaringan)
└── tests/                      # Unit test biner nyata (Vitest, tanpa mock parser)
    ├── helpers/binary-builders.ts
    ├── jpeg-exif-cleaner.test.ts
    ├── clean-and-raster.test.ts
    └── corrupted-and-large.test.ts
```

---

## Cara Menjalankan & Menguji Secara Lokal

### Prasyarat
- **Node.js** versi `18+` (disarankan `20 LTS` atau terbaru) dan `npm`.

### 1. Instalasi Dependency
```bash
cd pembersih-metadata-foto
npm install
```

### 2. Menjalankan Server Pengembangan
```bash
npm run dev
```

### 3. Menjalankan Pengujian Biner Otomatis (Vitest) & Pemeriksaan Tipe
```bash
npm test
npm run typecheck
```
Suite pengujian memverifikasi langsung terhadap byte buffer biner:
- Pembacaan EXIF + GPS pada format **Little-Endian (`"II"`)** maupun **Big-Endian (`"MM"`)**, serta jaminan slice stream piksel **`SOS` (`0xFFDA`) hingga `EOI` (`0xFFD9`) 100% identik byte-demi-byte** setelah pembersihan.
- Deteksi gambar bersih (`hasMetadata === false`) pada JPEG polos dan PNG screenshot.
- Ketahanan terhadap file palsu (teks/`%PDF` berekstensi `.jpg` -> `UnsupportedFormatError`), file terpotong (`CorruptedImageError`), serta offset TIFF di luar batas buffer dan siklus pointer IFD (`MalformedExifError`).
- Uji beban buffer JPEG berukuran besar (**>= 20 MB**) selesai dalam puluhan milidetik tanpa kebocoran memori.

### 4. Membangun & Mempratinjau Bundle Statis Produksi
```bash
npm run build
npm run preview
```
Hasil build tersimpan sepenuhnya di dalam folder statis `dist/`.

---

## Panduan Deploy Statis Gratis

Karena konfigurasi Vite menggunakan `base: './'` dan menghasilkan aset statis murni tanpa server-side runtime, folder `dist/` dapat langsung dipublikasikan ke layanan hosting statis mana pun:

### A. Cloudflare Pages
1. Hubungkan repositori Git ke dashboard **Cloudflare Pages** (atau unggah folder `dist/` melalui *Direct Upload*).
2. Atur konfigurasi build:
   - **Root directory**: `pembersih-metadata-foto`
   - **Build command**: `npm run build`
   - **Build output directory**: `dist`

### B. Netlify
1. Impor proyek di **Netlify** atau tarik-lepas folder `dist/` ke halaman *Netlify Drop*.
2. Bila terhubung ke Git, isi pengaturan berikut:
   - **Base directory**: `pembersih-metadata-foto`
   - **Build command**: `npm run build`
   - **Publish directory**: `pembersih-metadata-foto/dist`

### C. GitHub Pages
1. Jalankan `npm run build` untuk menghasilkan folder `dist/`.
2. Publikasikan isi `dist/` ke branch `gh-pages` atau gunakan workflow GitHub Actions resmi `actions/upload-pages-artifact` dengan `path: ./pembersih-metadata-foto/dist`.
3. Karena `base: './'` sudah aktif di `vite.config.ts`, seluruh path JavaScript, CSS, dan Web Worker tetap berjalan normal baik di domain utama maupun di subpath `https://<username>.github.io/<nama-repo>/`.

---

## Daftar Keputusan Teknis

1. **Parser & Stripper 0-Dependency (`ArrayBuffer`, `DataView`, `Uint8Array`)**: Memberi kontrol penuh atas pemeriksaan batas memori (*bounds check*), pembacaan endianness `"II"` vs `"MM"`, penanganan byte padding `0xFF` beruntun, serta deteksi siklus pointer IFD tanpa risiko *silent failure* dari library pihak ketiga.
2. **Isolasi Kompilasi `src/core/` (`tsconfig.core.json` dengan `lib: ["ES2022"]`)**: Menjamin secara matematis pada waktu kompilasi bahwa domain pemrosesan byte bebas 100% dari API DOM (`window`, `document`, `<canvas>`) maupun global Web Worker.
3. **Lossless Byte Slicing pada JPEG (Tanpa `<canvas>`)**: Mempertahankan tabel kuantisasi (`DQT`), tabel Huffman (`DHT`), header frame (`SOF*`), profil warna (`APP2` `ICC_PROFILE`), penanda transformasi warna (`APP14` `Adobe` 12-byte), serta seluruh bitstream piksel `SOS..EOI` secara utuh tanpa *generation loss*.
4. **Penanganan Transparan Tag EXIF `Orientation` (`0x0112`)**:
   - Secara default, seluruh segmen `APP1` dihapus sehingga **0 field metadata tersisa**.
   - Apabila foto asli memakai `Orientation > 1` (mis. potret ponsel kode `6`), UI menampilkan penjelasan trade-off rotasi visual dan menyediakan opsi opsional untuk menyisakan segmen `APP1` sintetis minimal (36 byte) yang **hanya** berisi tag `Orientation` tanpa GPS, identitas perangkat, atau waktu.
5. **Penghapusan Chunk Langsung pada PNG & RIFF WebP**: Menghapus chunk `eXIf`, `tEXt`, `zTXt`, `iTXt`, dan `tIME` pada PNG serta sub-chunk `EXIF` dan `XMP ` pada WebP (disertai pembersihan bit flag fitur pada header `VP8X` dan pembaruan ukuran kontainer `RIFF`).
6. **`fflate` sebagai Satu-Satunya Runtime Dependency**: Digunakan khusus untuk mengemas unduhan banyak foto ke dalam satu file `.zip` dengan mode `level: 0` (*STORE*) yang instan dan ringan karena file gambar sudah terkompresi.

---

## Batasan Sistem & Daftar Ditunda (Di Luar Cakupan MVP)

### Batasan Sistem Saat Ini
- Format gambar yang didukung dibatasi secara ketat berdasarkan *magic bytes* untuk **JPEG**, **PNG**, dan **WebP** (format HEIC/HEIF, AVIF, GIF, TIFF mentah, dan RAW kamera akan ditolak secara eksplisit dengan `UnsupportedFormatError`).
- Pemrosesan menggunakan memori RAM tab browser perangkat; pengunduhan arsip ZIP sekaligus disarankan untuk ukuran gabungan batch yang sesuai dengan kapasitas RAM perangkat (umumnya nyaman hingga beberapa ratus MB per batch).

### Daftar Ditunda (Sengaja Ditunda untuk Iterasi Berikutnya)
- **Dukungan Dokumen PDF / DOCX**: Ditunda karena membutuhkan parser pohon objek PDF dan kontainer ZIP XML Office tersendiri.
- **Edit Selektif Satu Tag Metadata Tertentu**: Ditunda; fokus MVP adalah penghapusan menyeluruh demi kepastian privasi.
- **Virtualisasi Ratusan File Sekaligus di DOM**: Ditunda; daftar kartu saat ini ditujukan untuk penggunaan batch harian dengan pencabutan `URL.revokeObjectURL` terkelola.
- **PWA / Service Worker Offline**: Ditunda agar distribusi rilis perdana tetap sesederhana aset HTML/JS/CSS statis murni tanpa manajemen invalidasi cache Service Worker.

---

## Rangkuman Pelajaran Hari 1

1. **Anatomi Segmen Byte JPEG (`ISO/IEC 10918-1`)**:
   - Setiap segmen diawali `0xFF` (boleh didahului sejumlah byte padding `0xFF` beruntun). Marker mandiri (`SOI` `0xFFD8`, `EOI` `0xFFD9`, `RST0..RST7` `0xFFD0..0xFFD7`, `TEM` `0xFF01`) tidak memiliki panjang segmen, sedangkan segmen bermuatan memiliki panjang `uint16` Big-Endian yang mencakup 2 byte field panjang itu sendiri (`payload = length - 2`).
   - Penelusuran segmen header wajib berhenti tepat di `SOS` (`0xFFDA`) karena data setelah header `SOS` adalah *entropy-coded bitstream* yang menggunakan *byte stuffing* (`0xFF 0x00`) tanpa deklarasi panjang segmen.
2. **Struktur TIFF Header & IFD di Dalam `APP1` EXIF**:
   - Seluruh pointer 32-bit di dalam EXIF dihitung relatif terhadap byte pertama header TIFF (`"II"` `0x4949` atau `"MM"` `0x4D4D`, diikuti `0x002A` dan offset `IFD0`), **bukan** dari byte ke-0 file JPEG.
   - Nilai tag berukuran `<= 4` byte disimpan *inline* secara **left-justified** tepat pada offset `entry + 8` baik untuk Little-Endian maupun Big-Endian — membaca `uint16` harus langsung dari `entry + 8` agar tidak tergeser 16 bit pada file `"MM"`.
3. **Trade-off Lossless Byte Slicing vs `<canvas>` Re-encode**:
   - `<canvas>.toBlob('image/jpeg')` mendekode gambar ke bitmap RGBA mentah (ratusan MB RAM untuk foto 48 MP) lalu mengenkode ulang dengan matriks kuantisasi baru yang merusak kualitas piksel asli (*generation loss*) dan berisiko menghilangkan profil warna `ICC_PROFILE`.
   - *Lossless byte slicing* membuang segmen metadata sensitif dalam hitungan milidetik sambil menjaga stream piksel `SOS..EOI` dan profil warna `ICC_PROFILE` **100% utuh bit-demi-bit**, dengan satu-satunya trade-off yang perlu dikelola secara eksplisit adalah tag `Orientation` (`0x0112`).
