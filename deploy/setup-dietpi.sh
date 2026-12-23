#!/usr/bin/env bash
set -euo pipefail

echo "=== SambaFy DietPi Setup Helper ==="

# 1. Install mpv, alsa-utils, ffmpeg & yt-dlp untuk output speaker ALSA + YouTube Download
echo "[1/4] Menginstall mpv, alsa-utils, ffmpeg, dan yt-dlp..."
apt-get update -y
apt-get install -y mpv alsa-utils ffmpeg curl
curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
chmod a+rx /usr/local/bin/yt-dlp

# 2. Pastikan folder musik Samba tersedia
MUSIC_DIR="${MUSIC_DIR:-/root/iamraf_share/music}"
echo "[2/4] Memastikan folder musik ada: $MUSIC_DIR"
mkdir -p "$MUSIC_DIR"

# 3. Cek perangkat audio ALSA
echo "[3/4] Daftar perangkat audio ALSA:"
aplay -l || echo "Perhatian: aplay -l tidak menemukan kartu suara (cek dietpi-config -> Audio)."

# 4. Buat database PostgreSQL samba_music jika belum ada
echo "[4/4] Cek PostgreSQL..."
if command -v psql >/dev/null 2>&1; then
  su - postgres -c "psql -tc \"SELECT 1 FROM pg_database WHERE datname = 'samba_music'\" | grep -q 1 || psql -c \"CREATE DATABASE samba_music;\"" || true
  echo "Database 'samba_music' siap. Pastikan password user postgres sesuai di .env."
else
  echo "psql tidak ditemukan; pastikan PostgreSQL sudah aktif dan buat database 'samba_music'."
fi

echo ""
echo "Selesai! Langkah berikutnya:"
echo "  1. cp .env.example .env && nano .env"
echo "  2. bun run start"
echo "  3. (Opsional auto-start) cp deploy/samba-music.service /etc/systemd/system/ && systemctl daemon-reload && systemctl enable --now samba-music"
