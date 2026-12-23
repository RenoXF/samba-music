import path from "path";

export interface AppConfig {
  port: number;
  host: string;
  musicDir: string;
  databaseUrl: string;
  dbFallbackSqlite: boolean;
  sqlitePath: string;
  alsaDevice: string;
  mpvSocketPath: string;
  coverCacheDir: string;
  maxUploadBytes: number;
  autoScanMinutes: number;
}

export const config: AppConfig = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || "0.0.0.0",
  musicDir: path.resolve(process.env.MUSIC_DIR || "/root/iamraf_share/music"),
  databaseUrl: process.env.DATABASE_URL || "",
  dbFallbackSqlite:
    process.env.DB_FALLBACK_SQLITE === "true" ||
    (!process.env.DATABASE_URL && process.env.NODE_ENV !== "production"),
  sqlitePath: path.resolve(process.env.SQLITE_PATH || "./.cache/samba-music.sqlite"),
  alsaDevice: process.env.ALSA_DEVICE || "default",
  mpvSocketPath: process.env.MPV_SOCKET_PATH || "/tmp/samba-music-mpv.sock",
  coverCacheDir: path.resolve(process.env.COVER_CACHE_DIR || "./.cache/covers"),
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 150) * 1024 * 1024,
  autoScanMinutes: Math.max(0, Number(process.env.AUTO_SCAN_MINUTES ?? 5) || 0),
};

export const SUPPORTED_AUDIO_EXTENSIONS: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".webm": "audio/webm",
  ".wma": "audio/x-ms-wma",
};

export const COVER_FILENAMES = new Set([
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "cover.webp",
  "folder.jpg",
  "folder.jpeg",
  "folder.png",
  "front.jpg",
  "front.jpeg",
  "front.png",
  "album.jpg",
  "album.jpeg",
  "album.png",
]);
