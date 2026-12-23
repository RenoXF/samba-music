# SambaFy — Bun Web & ALSA Music Player untuk DietPi

Music player berbasis web bergaya **Spotify** yang dibangun dengan **Bun** (zero npm dependencies, super ringan untuk laptop jadul dengan DietPi headless). Membaca koleksi musik langsung dari folder Samba `/root/iamraf_share/music`, menyimpan metadata/playlist/riwayat di **PostgreSQL**, dan mendukung **dual output audio** yang bisa diganti kapan saja:

- **Web Browser**: Stream audio (dengan HTTP Range seeking) ke HP atau PC yang membuka web.
- **Speaker Laptop DietPi (ALSA)**: Web berfungsi sebagai remote control (ala Spotify Connect) untuk memutar lagu langsung lewat colokan audio/speaker laptop DietPi menggunakan `mpv --ao=alsa` + sinkronisasi real-time WebSocket antar semua perangkat.

## Fitur Utama

- **Dual Output Switcher (Web ↔ DietPi ALSA)** dengan **seamless handoff** (lanjut di detik yang sama saat pindah output) + pilihan hardware ALSA device (`aplay -l`) langsung dari UI.
- **Browse Samba Folders**: Navigasi hierarki folder `/root/iamraf_share/music` lengkap dengan breadcrumb, tombol *Play Folder*, buat folder baru, dan *Rescan Library* incremental.
- **Metadata & Cover Art Otomatis**: Parser bawaan (ID3v2 untuk MP3, FLAC, M4A/MP4, WAV, plus fallback `ffprobe` jika ada) + deteksi `cover.jpg` / `folder.jpg` dan cache cover ter-deduplikasi.
- **Fitur Lengkap ala Spotify**: Home (Recently Played, Sering Diputar, Baru Ditambahkan), Search cepat, All Songs + sorting, Liked Songs, Playlist CRUD (dengan cover mosaic 2x2), Queue drawer, Shuffle & Repeat (`off` / `all` / `one`), Media Session lockscreen, dan shortcut keyboard (`Space`, `/`, `N`, `P`, `M`, `←`/`→`).
- **Upload & Hapus File Musik**: Drag & drop upload multi-file ke subfolder Samba mana pun dan hapus file langsung dari web.
- **Download Langsung dari YouTube**: Paste link YouTube / YouTube Music (single lagu atau playlist), pilih folder tujuan & format (MP3/M4A/OPUS/FLAC), otomatis ekstrak audio + metadata + cover art lewat `yt-dlp` & `ffmpeg` dengan live progress bar, lalu langsung masuk library Samba.
- **PostgreSQL Native**: Menggunakan driver `Bun.sql` bawaan Bun — tabel dibuat otomatis saat pertama dijalankan.

---

## Persiapan di Laptop DietPi

### 1. Install `mpv`, `alsa-utils`, `ffmpeg`, dan `yt-dlp`

```bash
sudo apt update
sudo apt install -y mpv alsa-utils ffmpeg curl
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp
```

*(Disarankan mengunduh binary `yt-dlp` terbaru langsung dari GitHub release agar selalu kompatibel dengan perubahan YouTube. Untuk update di kemudian hari cukup jalankan `sudo yt-dlp -U`.)*

Cek speaker ALSA sudah terdeteksi dan tidak di-mute:

```bash
aplay -l
alsamixer   # pastikan Master & Speaker tidak MM (tekan M untuk unmute, panah atas untuk naikkan volume)
```

> **Tip DietPi**: Jika suara belum muncul, jalankan `dietpi-config` → **Audio Options** → aktifkan Sound Card internal laptop.

### 2. Siapkan Database PostgreSQL

Buat database `samba_music` (jika belum ada):

```bash
sudo -u postgres psql -c "CREATE DATABASE samba_music;"
```

Jika user `postgres` belum punya password atau ingin membuat user khusus:

```bash
sudo -u postgres psql -c "ALTER USER postgres WITH PASSWORD 'password_anda';"
```

### 3. Konfigurasi `.env`

Salin `.env.example` menjadi `.env` lalu sesuaikan `DATABASE_URL` dan `ALSA_DEVICE`:

```bash
cp .env.example .env
nano .env
```

Contoh isi `.env`:

```env
PORT=3000
HOST=0.0.0.0
MUSIC_DIR=/root/iamraf_share/music
DATABASE_URL=postgres://postgres:password_anda@127.0.0.1:5432/samba_music
ALSA_DEVICE=default
```

> Jika laptop punya beberapa output audio (misal HDMI dan Jack 3.5mm), lihat hasil `aplay -l` lalu isi `ALSA_DEVICE=plughw:0,0` (atau ganti langsung dari menu **Connect to a device** di pojok kanan bawah web).

### 4. Jalankan Aplikasi

```bash
bun run start
```

Lalu buka dari browser HP/PC di jaringan yang sama:

```text
http://<IP-DIETPI>:3000
```

### 5. Auto-Start saat Boot (Systemd Service)

Jika proyek diletakkan di `/opt/samba-music`:

```bash
sudo cp deploy/samba-music.service /etc/systemd/system/samba-music.service
sudo systemctl daemon-reload
sudo systemctl enable --now samba-music
sudo systemctl status samba-music
```

Lihat log secara live:

```bash
journalctl -u samba-music -f
```

## Struktur Proyek

- `src/server.ts` — HTTP server, REST API, Upload/Delete, dan WebSocket sync
- `src/db/index.ts` — Layer PostgreSQL (`Bun.sql`) + auto-migration skema
- `src/services/scanner.ts` — Scanner incremental folder Samba `/root/iamraf_share/music`
- `src/services/metadata.ts` — Ekstraktor metadata MP3/FLAC/M4A/WAV + cache cover art
- `src/services/alsaPlayer.ts` — Controller speaker ALSA via `mpv` UNIX IPC socket
- `src/services/downloader.ts` — YouTube Downloader berbasis `yt-dlp` + `ffmpeg` dengan progress real-time & auto-index
- `src/services/stream.ts` — HTTP `206 Partial Content` audio streaming & cover serving
- `public/` — Antarmuka web Spotify-style (HTML/CSS/JS murni, tanpa build step)
- `deploy/` — Systemd service & skrip helper setup DietPi
