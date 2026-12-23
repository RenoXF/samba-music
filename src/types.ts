export interface Track {
  id: number;
  file_path: string;
  folder: string;
  filename: string;
  title: string;
  artist: string;
  album: string;
  track_number: number | null;
  year: number | null;
  genre: string | null;
  duration: number;
  file_size: number;
  mime_type: string;
  cover_key: string | null;
  mtime_ms: number;
  play_count: number;
  last_played_at: string | null;
  is_liked: boolean;
  liked_at: string | null;
  created_at: string;
}

export interface Playlist {
  id: number;
  name: string;
  description: string;
  cover_key: string | null;
  created_at: string;
  updated_at: string;
  track_count?: number;
  total_duration?: number;
  cover_keys?: string[];
}

export interface PlaylistTrackRow extends Track {
  position: number;
  added_at: string;
}

export type RepeatMode = "off" | "all" | "one";
export type OutputMode = "web" | "alsa";
export type NonstopSource = "playlists" | "folders" | "liked" | "all";

export interface AlsaPlayerState {
  available: boolean;
  playerBinary: string | null;
  error: string | null;
  device: string;
  status: "stopped" | "playing" | "paused";
  currentTrack: Track | null;
  queue: Track[];
  currentIndex: number;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  autoNonstop: boolean;
  nonstopSource: NonstopSource;
  normalize: boolean;
  currentPlaylistId: number | null;
  currentPlaylistName: string | null;
  recovering?: boolean;
}

export interface AlsaDeviceInfo {
  id: string;
  label: string;
  card: number;
  device: number;
}

export type DownloadFormat = "mp3" | "m4a" | "opus" | "flac";
export type DownloadQuality = "0" | "192K" | "128K";
export type DownloadStatus = "queued" | "downloading" | "converting" | "indexing" | "completed" | "failed" | "cancelled";

export interface DownloadJob {
  id: string;
  url: string;
  title: string;
  artist: string | null;
  thumbnail: string | null;
  folder: string;
  format: DownloadFormat;
  quality: DownloadQuality;
  allowPlaylist: boolean;
  autoCategorize: boolean;
  targetPlaylistId: number | null;
  skipExisting: boolean;
  isSearchQuery: boolean;
  categoryLabel: string | null;
  customFilename: string | null;
  status: DownloadStatus;
  progress: number;
  speed: string | null;
  eta: string | null;
  currentItem: number;
  totalItems: number;
  message: string;
  error: string | null;
  trackIds: number[];
  tracks: Track[];
  createdAt: string;
  finishedAt: string | null;
}

export interface YoutubePreviewInfo {
  title: string;
  channel: string;
  duration: number;
  thumbnail: string | null;
  isPlaylist: boolean;
  entryCount: number;
  webpageUrl: string;
}

