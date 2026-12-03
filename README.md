# PPOB Bot Ecosystem — Dokumentasi & Tutorial Lengkap

**PPOB Bot Ecosystem** adalah sistem penjualan produk digital otomatis (pulsa, paket data, token listrik, e-wallet, voucher game, dan produk Digiflazz lainnya) yang menggabungkan **Bot WhatsApp**, **Bot Telegram**, dan **Admin Dashboard Web** ke dalam satu server **Node.js + Express** dengan database **SQLite persisten (WAL mode)**.

Seluruh kanal (WhatsApp, Telegram, dan Web Dashboard) memakai satu *Shared Service Layer* dan satu database SQLite sebagai sumber kebenaran tunggal (*Single Source of Truth*), sehingga stok, harga, margin, kupon, transaksi, maupun saldo kredit refund pelanggan selalu sinkron secara *real-time*.

---

## Penjelasan Singkat Cara Kerja Sistem

1. **Alur Pembelian Pelanggan**:
   - Pelanggan memesan melalui **Bot Telegram** atau **Bot WhatsApp** (bisa memilih kategori/operator atau langsung mengirim nomor tujuan untuk deteksi operator otomatis).
   - Pelanggan dapat membayar menggunakan **QRIS (MyZZStore Payment Gateway)** dengan kode unik otomatis (berlaku sesuai `INVOICE_EXPIRY_MINUTES`, default 5 menit) atau langsung memakai **Saldo Kredit Refund Internal** (jika saldo mencukupi).
2. **Pemrosesan ke Supplier (Digiflazz)**:
   - Setelah pembayaran terverifikasi `PAID` (lewat *polling* cepat MyZZStore atau callback/webhook), server langsung menembak API **Digiflazz** secara idempoten.
   - Status transaksi dipantau otomatis lewat **Webhook Digiflazz** (`/api/webhooks/digiflazz`) maupun **Scheduler Inquiry** berkala.
3. **Penanganan Kegagalan & Refund Otomatis**:
   - Jika Digiflazz menyatakan transaksi **gagal definitif**, server otomatis mengembalikan dana (**total bayar termasuk kode unik**) ke **Saldo Kredit Refund Internal** pelanggan — dan tidak memiliki fitur deposit/top-up bebas.
   - Admin dapat melakukan **Tembak Ulang** (maksimal **1 jam** setelah transaksi dinyatakan gagal dan **belum direfund**), atau mengirim **Penyesuaian Saldo** yang wajib mendapat **persetujuan (ACC) Owner via Telegram** (kecuali jika diajukan langsung oleh Owner melalui Telegram).
4. **Identitas & Penghubungan Akun**:
   - Pengguna dikenali langsung menggunakan **ID Telegram** atau **Nomor WhatsApp / LID** (tanpa menampilkan kode internal `CUS-...`).
   - Pelanggan dapat menggabungkan akun WhatsApp dan Telegram mereka dengan perintah `/hubungkan` / `hubungkan` agar riwayat dan saldo dipakai bersama.

---

## Arsitektur Proyek

```text
├── .npmrc                        # Konfigurasi npm (allow-git=all untuk Baileys di Pterodactyl)
├── .env.example                  # Template seluruh variabel environment (tanpa secret)
├── server.ts                     # Entry point utama (Migrasi -> Recovery -> Scheduler -> Express -> Bots)
├── server/
│   ├── config/env.ts             # Loader & validator .env + diagnostik Digiflazz
│   ├── logging/logger.ts         # Structured logger (otomatis menyensor secret/API key)
│   ├── database/
│   │   ├── connection.ts         # Koneksi SQLite WAL + busy_timeout + transaksi atomik
│   │   └── migrate.ts            # Migrasi tabel & trigger immutability ledger/audit
│   ├── domain/                   # Aturan bisnis murni (harga, margin, kupon, state machine, RBAC)
│   ├── integrations/
│   │   ├── myzzstore.gateway.ts  # Adapter MyZZStore QRIS (/create-qris, /check-payment)
│   │   └── digiflazz.*.ts        # Adapter Digiflazz v1 (sync harga, transaksi, inquiry, cek saldo, webhook)
│   ├── services/                 # Shared Service Layer (transaksi, pembayaran, refund, notifikasi, Turnstile, dll.)
│   ├── bots/
│   │   ├── whatsapp.*.ts         # Baileys Pairing Code, sesi persisten, proteksi antispam
│   │   └── telegram.*.ts         # Telegraf command, inline button, menu admin, ACC Owner
│   ├── workers/scheduler.ts      # Polling pembayaran, inquiry supplier, rekonsiliasi, cron sync & backup
│   ├── http/                     # Express API, Auth, Rate Limiter, Webhook & Admin Routes
│   └── scripts/                  # CLI (migrate.ts, backup.ts, reset-admin.ts)
└── src/                          # React + Vite Admin Dashboard + Cloudflare Turnstile Login
```

---

## Prasyarat & Persiapan Akun

Siapkan hal-hal berikut sebelum instalasi:

1. **Server / Hosting**:
   - VPS Linux (Ubuntu/Debian) atau Panel **Pterodactyl** dengan **Node.js 20 LTS / 22 LTS** dan **npm**.
   - Domain HTTPS yang diarahkan ke server (wajib jika menggunakan **Telegram Webhook**, **Digiflazz Webhook**, atau **Cloudflare Turnstile**).
2. **MyZZStore Payment Gateway** (`https://gateway.myzzstore.my.id`):
   - Salin **API Key** (`PAYMENT_GATEWAY_API_KEY`). Sistem sudah mendukung mode *API-Key only* dengan endpoint default `/create-qris` dan `/check-payment`.
3. **Akun Digiflazz**:
   - Buka dashboard Digiflazz → **Atur Koneksi → API**:
     - Catat **Username API** (bukan email login!) dan **Production API Key**.
     - Daftarkan **IP Server** Anda di whitelist IP Production Digiflazz.
     - (Direkomendasikan) Aktifkan **Webhook Digiflazz** ke URL `https://domain-anda.com/api/webhooks/digiflazz` dan catat **Secret Key** untuk `DIGIFLAZZ_WEBHOOK_SECRET`.
4. **Bot Telegram** (via `@BotFather`):
   - Buat bot baru dengan `/newbot` dan catat **Bot Token**.
   - Catat **ID Telegram numerik Anda** (cek lewat `@userinfobot`) untuk diisi ke `OWNER_TELEGRAM_ID`.
5. **Nomor WhatsApp Khusus Bot** (opsional jika ingin bot WA aktif):
   - Nomor HP aktif dengan format internasional tanpa `+` (contoh: `6281234567890`).
6. **Cloudflare Turnstile** *(opsional, direkomendasikan untuk mengamankan halaman login)*:
   - Gratis di dashboard Cloudflare → **Turnstile** → **Add widget** (lihat langkah detail di bagian Keamanan Login).

---

## Tutorial Instalasi Lengkap (Step-by-Step)

### Langkah 1: Download / Clone Proyek & Instal Dependency

Masuk ke folder proyek di VPS atau direktori root Pterodactyl (`/home/container`):

```bash
git clone <url-repo-anda> ppob-bot
cd ppob-bot
npm install
```

> **Catatan Pterodactyl**: Pastikan file `.npmrc` tetap ada di root proyek dengan isi `allow-git=all` agar instalasi dependency WhatsApp berjalan lancar.

### Langkah 2: Build Frontend Dashboard Admin

```bash
npm run build
```

Perintah ini mengompilasi tampilan React Admin Dashboard ke folder `dist/` agar langsung disajikan oleh Express di port `3000`.

### Langkah 3: Buat Direktori Persisten & File `.env`

```bash
mkdir -p data data/whatsapp-session backups logs
chmod -R 755 data backups logs
cp .env.example .env
```

Buka `.env` dengan editor (`nano .env` atau File Manager Pterodactyl) dan isi variabel sesuai panduan di bawah ini.

### Langkah 4: Konfigurasi Wajib di `.env`

#### A. Umum, Database & Keamanan Login
```env
NODE_ENV=production
PORT=3000
SHOP_NAME=Nama Toko Anda
APP_TIMEZONE=Asia/Jakarta
APP_URL=https://dashboard.domainanda.com

# Login Admin Dashboard
DASHBOARD_AUTH_USER=admin
DASHBOARD_AUTH_PASSWORD=PasswordKuatMinimal12Karakter!
SESSION_SECRET=isi_string_acak_minimal_32_karakter

# Akun Owner Utama (wajib agar bisa ACC penyesuaian saldo & akses menu admin bot)
OWNER_TELEGRAM_ID=123456789
OWNER_TELEGRAM_USERNAME=username_admin_tanpa_at
OWNER_WHATSAPP_JID=6281234567890@s.whatsapp.net

# Proxy (set true jika memakai Nginx / Cloudflare / Pterodactyl Reverse Proxy / Cloud Run)
TRUST_PROXY=true
```

> **Tips**: Jika `DIGIFLAZZ_API_KEY` atau password Anda mengandung karakter `#`, bungkus nilainya dengan tanda kutip ganda, misalnya `DIGIFLAZZ_API_KEY="abc#123xyz"`, agar tidak terpotong sebagai komentar oleh parser `.env`.

#### B. Payment Gateway MyZZStore
```env
PAYMENT_GATEWAY_BASE_URL=https://gateway.myzzstore.my.id
PAYMENT_GATEWAY_API_KEY=api_key_myzzstore_anda
PAYMENT_GATEWAY_CREATE_PATH=/create-qris
PAYMENT_GATEWAY_STATUS_PATH=/check-payment
```

#### C. Supplier Digiflazz
```env
DIGIFLAZZ_USERNAME=username_api_digiflazz
DIGIFLAZZ_API_KEY="api_key_production_digiflazz"
DIGIFLAZZ_BASE_URL=https://api.digiflazz.com/v1
DIGIFLAZZ_PRICE_SYNC_CRON=0 */6 * * *
# Opsional: sinkron otomatis berbasis menit (5-1440), contoh setiap 30 menit:
# DIGIFLAZZ_PRICE_SYNC_INTERVAL_MINUTES=30
DIGIFLAZZ_WEBHOOK_SECRET=secret_webhook_digiflazz_anda
```

#### D. Bot Telegram
```env
TELEGRAM_ENABLED=true
TELEGRAM_BOT_TOKEN=1234567890:AAFxxxxxxxxxxxxxxxxxxxxxxxxxxx
TELEGRAM_BOT_USERNAME=nama_bot_tanpa_at
# Gunakan 'webhook' jika server pakai HTTPS publik, atau 'polling' jika masih lokal/tanpa domain
TELEGRAM_MODE=webhook
# Jika TELEGRAM_MODE=webhook, otomatis memakai ${APP_URL}/api/telegram/webhook (bisa dioverride di bawah)
TELEGRAM_WEBHOOK_URL=https://dashboard.domainanda.com/api/telegram/webhook
TELEGRAM_WEBHOOK_SECRET=token_rahasia_webhook_telegram
```

#### E. Bot WhatsApp
```env
WHATSAPP_ENABLED=true
WHATSAPP_SESSION_DIR=data/whatsapp-session
```

#### F. 5 Grup / Channel Log Otomatis (Telegram & WhatsApp)
Sistem memisahkan notifikasi otomatis ke **5 kanal** agar grup operasional rapi:

| No | Fungsi Grup / Channel | Variabel Telegram | Variabel WhatsApp |
| --- | --- | --- | --- |
| 1 | Log Event Layanan & Sistem Admin | `TELEGRAM_SERVICE_LOG_CHAT_ID` | `WHATSAPP_SERVICE_LOG_GROUP` |
| 2 | Log Semua Transaksi Admin | `TELEGRAM_TRANSACTION_LOG_CHAT_ID` | `WHATSAPP_TRANSACTION_LOG_GROUP` |
| 3 | Log Transaksi Sukses (Full Tanpa Sensor) | `TELEGRAM_SUCCESS_LOG_CHAT_ID` | `WHATSAPP_SUCCESS_LOG_GROUP` |
| 4 | Grup / Channel Testimoni Member (Disensor) | `TELEGRAM_TESTIMONY_CHAT_ID` | `WHATSAPP_TESTIMONY_GROUP` |
| 5 | **Grup Transaksi Gagal Digiflazz** (+ Tombol **Tembak Ulang** & **Penyesuaian Saldo**) | `TELEGRAM_FAILED_LOG_CHAT_ID` | `WHATSAPP_FAILED_LOG_GROUP` |

> **Cara cek ID Grup Telegram**: Masukkan bot ke grup lalu jadikan Admin grup. Teruskan pesan apa saja dari grup tersebut ke `@userinfobot` atau `@RawDataBot` (format ID grup biasanya diawali `-100...`). Untuk channel publik bisa memakai `@usernamechannel`.  
> **Format ID Grup WhatsApp**: Akhiran `@g.us` (contoh: `120363012345678901@g.us`).

### Langkah 5: Jalankan Migrasi Database & Start Server

```bash
# Inisialisasi skema SQLite & migrasi
npm run migrate

# Sinkronkan admin Owner dari .env ke database (opsional jika perlu reset admin)
npm run reset-admin

# Jalankan server produksi (direkomendasikan untuk Startup Command Pterodactyl)
npm start
```

Untuk pengembangan lokal (*development*), Anda dapat menjalankan:
```bash
npm run dev
```

Buka browser menuju `APP_URL` (atau `http://localhost:3000`) lalu login menggunakan `DASHBOARD_AUTH_USER` dan `DASHBOARD_AUTH_PASSWORD`.

---

## Cara Menghubungkan Bot WhatsApp (Pairing Code)

1. Pastikan `WHATSAPP_ENABLED=true` di `.env` dan server sudah berjalan.
2. **Cara 1 — Lewat Web Dashboard**:
   - Buka menu **Bot Management**.
   - Masukkan nomor WhatsApp bot (format `628xxxxxxxxxx`) lalu klik **Minta Pairing Code**.
3. **Cara 2 — Lewat Telegram Admin**:
   - Kirim `/set_bot_wa` ke bot Telegram Anda sebagai Owner/Admin → pilih **🔑 Minta Pairing Code** → masukkan nomor WhatsApp bot.
4. Di HP WhatsApp bot: buka **Perangkat Tertaut (Linked Devices) → Tautkan Perangkat → Tautkan dengan nomor telepon**, lalu ketik 8 digit Pairing Code yang muncul.
5. Setelah terhubung, sesi tersimpan otomatis di `data/whatsapp-session/` sehingga server tidak perlu pairing ulang saat restart.

---

## Cara Mengaktifkan Verifikasi Manusia Cloudflare Turnstile (Opsional)

Halaman login web sudah mendukung **Cloudflare Turnstile** secara opsional (otomatis aktif jika kedua key diisi di `.env`, sehingga Anda tidak akan terkunci di lokal saat key masih kosong).

1. Login ke dashboard **Cloudflare** → pilih menu **Turnstile** di sidebar kiri.
2. Klik **Add widget**, isi nama bebas (misalnya `Dashboard Admin PPOB`).
3. Di bagian **Hostname Management**, tambahkan domain dashboard Anda (misalnya `dashboard.domainanda.com`, dan `localhost` bila ingin uji coba lokal).
4. Pilih **Widget Mode: Managed**, lalu klik **Create**.
5. Salin **Site Key** dan **Secret Key** ke file `.env`:
   ```env
   CLOUDFLARE_TURNSTILE_SITE_KEY=0x4AAAAAAAxxxxxxxxxxxxxxxx
   CLOUDFLARE_TURNSTILE_SECRET_KEY=0x4AAAAAAAyyyyyyyyyyyyyyyy
   ```
6. Restart server. Kotak verifikasi keamanan Cloudflare akan langsung muncul di halaman login, dan token diverifikasi langsung di backend ke server Cloudflare.

---

## Daftar Perintah Bot

### A. Perintah Pelanggan (Telegram & WhatsApp)
*Catatan WhatsApp: Bisa menggunakan perintah berawalan `!`, `.`, `/` atau langsung mengetik kata kunci/nomor saat berada di sesi pemesanan.*

| Perintah | Keterangan |
| --- | --- |
| `/start` / `menu` | Menampilkan menu utama & tombol cepat |
| `kategori` | Belanja berurutan dari Kategori → Brand/Operator → Produk |
| `pulsa` | Shortcut beli pulsa dengan deteksi operator otomatis dari nomor HP |
| `produk [halaman]` | Melihat katalog seluruh produk aktif |
| `cari_produk <kata>` | Mencari produk berdasarkan nama/SKU/brand |
| `order <SKU> <TUJUAN>` | Order langsung tanpa navigasi menu |
| `status <TRX_ID>` | Cek status pesanan beserta QRIS/SN |
| `riwayat` | Melihat 5 transaksi terakhir & saldo kredit refund |
| `profil` | Statistik akun, total transaksi, dan saldo kredit |
| `voucher <KODE>` | Klaim atau pasang kode promo/diskon |
| `hubungkan [KODE]` | Menghubungkan akun Telegram ↔ WhatsApp |
| `batal` | Membatalkan transaksi pending (minimal 30 detik setelah dibuat) |
| `bantuan` | Panduan singkat cara transaksi |

### B. Perintah Admin Telegram
*Hanya akun dengan ID Telegram yang terdaftar di `OWNER_TELEGRAM_ID` atau tabel Admin Dashboard.*

| Perintah | Keterangan |
| --- | --- |
| `/admin` | Membuka panel menu cepat Admin Telegram |
| `/saldo_digiflazz` *(atau `/cek_saldo_digiflazz`)* | Cek saldo deposit akun Digiflazz secara *live* |
| `/konfigurasi` | Menu pengaturan (Deskripsi konfirmasi, Refresh harga, Margin, Kredit saldo, Voucher, Bot WA) |
| `/set_saldo` | Penyesuaian saldo kredit user (`+nominal` / `-nominal`) |
| `/transaksi [hal]` | Ringkasan omzet & daftar transaksi terbaru |
| `/riwayat_hari_ini` | Laporan transaksi hari berjalan |
| `/cari <TRX_ID>` | Detail lengkap transaksi |
| `/status_bot` | Status koneksi WA, Telegram, Scheduler & Maintenance |
| `/maintenance on\|off` | Mengaktifkan / mematikan mode maintenance bot |

---

## Panduan Operasional Penting

### 1. Cek Saldo Digiflazz
- **Via Web Dashboard**: Saldo Digiflazz tampil langsung di kartu **Saldo Akun Digiflazz (Admin)** pada halaman **Overview** serta tombol **Cek Saldo Digiflazz** di halaman **Transactions**.
- **Via Telegram**: Buka `/admin` → klik **💰 Saldo Digiflazz** atau ketik `/saldo_digiflazz`.

### 2. Alur Penyesuaian Saldo & Persetujuan (ACC) Owner via Telegram
- Setiap penyesuaian saldo (`+kredit` / `-debit`) yang diajukan melalui **Web Dashboard**, **Grup Gagal Digiflazz**, atau oleh **Admin non-Owner** via Telegram akan berstatus `PENDING` dan saldo pelanggan **belum berubah**.
- Bot Telegram otomatis mengirimkan pesan permintaan ke seluruh akun Telegram berstatus **OWNER** lengkap dengan tombol **`✅ Setujui (ACC)`** dan **`❌ Tolak`**.
- **Pengecualian**: Jika penyesuaian saldo diajukan langsung oleh **OWNER melalui akun Telegram Owner**, sistem otomatis langsung menyetujui (`Auto-ACC Owner`) tanpa menunggu klik tambahan.

### 3. Grup Transaksi Gagal Digiflazz & Aturan Tembak Ulang
- Setiap transaksi yang gagal definitif di Digiflazz (baik dari *polling*, *webhook*, maupun setelah tembak ulang gagal) otomatis dilaporkan ke grup log ke-5 (`TELEGRAM_FAILED_LOG_CHAT_ID` & `WHATSAPP_FAILED_LOG_GROUP`).
- Pada Telegram, laporan dilengkapi tombol **🔁 Tembak Ulang** dan **💳 Penyesuaian Saldo**.
- **Aturan Ketat Tembak Ulang** (berlaku di Dashboard maupun Tombol Grup):
  - Hanya aktif maksimal **1 jam** setelah transaksi dinyatakan gagal.
  - Tidak dapat dilakukan jika saldo transaksi **sudah direfund** ke pelanggan.

### 4. Mengatur Margin, Deskripsi & Jadwal Auto-Refresh Produk
- **Margin**: Atur di menu **Margin Settings** (Dashboard) atau `/set_margin` (Telegram). Prioritas harga jual: *Margin Produk → Margin Kategori → Margin Global*.
- **Deskripsi Produk & Pembayaran**: Sinkronisasi Digiflazz otomatis mengisi deskripsi produk dari Digiflazz tanpa menimpa deskripsi yang sudah Anda ubah manual.
- **Auto-Refresh Produk**: Dapat diatur berbasis interval menit (`5–1440`), jam harian, atau cron lewat menu **Products**.

### 5. Backup, Restore & Update Aplikasi

- **Backup Manual**:
  ```bash
  npm run backup
  ```
  Atau melalui Dashboard **Settings → Buat Backup Sekarang** (menggunakan SQLite Online Backup API ke folder `backups/`).
- **Restore Database**:
  1. Hentikan server terlebih dahulu.
  2. Cadangkan DB lama & bersihkan file WAL:
     ```bash
     cp data/database.sqlite data/database.sqlite.before-restore
     rm -f data/database.sqlite-wal data/database.sqlite-shm
     ```
  3. Salin file backup target ke `data/database.sqlite`:
     ```bash
     cp backups/database-YYYY-MM-DD_HH-MM-SS.sqlite data/database.sqlite
     ```
  4. Jalankan `npm run migrate`, lalu nyalakan kembali server (`npm start`).
- **Update Aplikasi Tanpa Menghapus Data**:
  Jangan pernah menghapus folder `data/`, `backups/`, `logs/`, atau file `.env`.
  ```bash
  git pull origin main
  npm install
  npm run build
  npm run migrate
  npm start
  ```

---

## Script CLI & Pengujian

| Perintah | Fungsi |
| --- | --- |
| `npm run dev` | Menjalankan server mode development (`tsx server.ts`) |
| `npm run build` | Build frontend React Dashboard ke `dist/` |
| `npm start` | Menjalankan server mode produksi (`--expose-gc`) |
| `npm run start:prod` | Sekaligus build frontend lalu start produksi |
| `npm run start:update` | Reset ke `origin/main`, install, build, dan start |
| `npm run migrate` | Menjalankan migrasi & pengecekan integritas SQLite |
| `npm run backup` | Membuat backup database SQLite secara manual |
| `npm run reset-admin` | Sinkronisasi ulang Owner dari `.env` (`--full` untuk reset total admin) |
| `npm run lint` | Pengecekan tipe TypeScript (`tsc --noEmit`) |
| `npm test` | Menjalankan seluruh pengujian otomatis (`server/**/*.test.ts`) |
