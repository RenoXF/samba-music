import { SQL } from "bun";
import fs from "fs";
import path from "path";
import { config } from "../config";
import type { NonstopSource, Playlist, PlaylistTrackRow, Track } from "../types";

export type DbDialect = "postgres" | "sqlite";

export interface UpsertTrackInput {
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
}

export interface FolderSummary {
  folder: string;
  track_count: number;
  total_duration: number;
  cover_key: string | null;
}

class Database {
  private sql!: SQL;
  public dialect: DbDialect = "postgres";
  public connectionLabel = "";

  async init(): Promise<void> {
    if (config.databaseUrl) {
      try {
        const pg = new SQL(config.databaseUrl);
        await pg.unsafe("SELECT 1");
        this.sql = pg;
        this.dialect = "postgres";
        this.connectionLabel = this.maskUrl(config.databaseUrl);
        await this.migrate();
        console.log(`[DB] Connected to PostgreSQL (${this.connectionLabel})`);
        return;
      } catch (err) {
        if (!config.dbFallbackSqlite) {
          console.error(
            `[DB] Failed to connect to PostgreSQL (${this.maskUrl(config.databaseUrl)}):`,
            err instanceof Error ? err.message : err
          );
          throw err;
        }
        console.warn(
          `[DB] PostgreSQL unavailable (${err instanceof Error ? err.message : err}), falling back to SQLite...`
        );
      }
    }

    if (!config.dbFallbackSqlite) {
      throw new Error(
        "DATABASE_URL is not configured. Set DATABASE_URL=postgres://... in .env (or DB_FALLBACK_SQLITE=true for local dev)."
      );
    }

    fs.mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
    this.sql = new SQL(`sqlite://${config.sqlitePath}`);
    this.dialect = "sqlite";
    this.connectionLabel = `sqlite://${config.sqlitePath}`;
    await this.sql.unsafe("PRAGMA foreign_keys = ON");
    await this.sql.unsafe("PRAGMA journal_mode = WAL");
    await this.migrate();
    console.log(`[DB] Connected to SQLite fallback (${config.sqlitePath})`);
  }

  private maskUrl(url: string): string {
    try {
      const parsed = new URL(url);
      if (parsed.password) parsed.password = "****";
      return parsed.toString();
    } catch {
      return "postgres://***";
    }
  }

  private async migrate(): Promise<void> {
    const isPg = this.dialect === "postgres";
    const pk = isPg ? "SERIAL PRIMARY KEY" : "INTEGER PRIMARY KEY AUTOINCREMENT";
    const ts = isPg ? "TIMESTAMPTZ" : "TEXT";
    const tsDefault = isPg ? "TIMESTAMPTZ NOT NULL DEFAULT NOW()" : "TEXT NOT NULL DEFAULT (datetime('now'))";
    const boolDefaultFalse = isPg ? "BOOLEAN NOT NULL DEFAULT FALSE" : "INTEGER NOT NULL DEFAULT 0";

    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS tracks (
        id ${pk},
        file_path TEXT UNIQUE NOT NULL,
        folder TEXT NOT NULL DEFAULT '',
        filename TEXT NOT NULL,
        title TEXT NOT NULL,
        artist TEXT NOT NULL DEFAULT 'Unknown Artist',
        album TEXT NOT NULL DEFAULT 'Unknown Album',
        track_number INTEGER,
        year INTEGER,
        genre TEXT,
        duration DOUBLE PRECISION NOT NULL DEFAULT 0,
        file_size BIGINT NOT NULL DEFAULT 0,
        mime_type TEXT NOT NULL DEFAULT 'audio/mpeg',
        cover_key TEXT,
        mtime_ms BIGINT NOT NULL DEFAULT 0,
        play_count INTEGER NOT NULL DEFAULT 0,
        last_played_at ${ts},
        is_liked ${boolDefaultFalse},
        liked_at ${ts},
        created_at ${tsDefault}
      )
    `);

    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS playlists (
        id ${pk},
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        cover_key TEXT,
        created_at ${tsDefault},
        updated_at ${tsDefault}
      )
    `);

    // Safe column migration for existing databases
    if (isPg) {
      await this.sql.unsafe(`ALTER TABLE playlists ADD COLUMN IF NOT EXISTS cover_key TEXT`);
    } else {
      try {
        await this.sql.unsafe(`ALTER TABLE playlists ADD COLUMN cover_key TEXT`);
      } catch {
        // column already exists in SQLite
      }
    }

    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS playlist_tracks (
        id ${pk},
        playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        added_at ${tsDefault},
        UNIQUE(playlist_id, track_id)
      )
    `);

    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS play_history (
        id ${pk},
        track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
        output_mode TEXT NOT NULL DEFAULT 'web',
        played_at ${tsDefault}
      )
    `);

    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at ${tsDefault}
      )
    `);

    // Indexes for snappy search & folder navigation on low-power hardware
    await this.sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_tracks_folder ON tracks(folder)`);
    await this.sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist)`);
    await this.sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album)`);
    await this.sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_tracks_liked ON tracks(is_liked)`);
    await this.sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pid ON playlist_tracks(playlist_id, position)`);
    await this.sql.unsafe(`CREATE INDEX IF NOT EXISTS idx_play_history_played ON play_history(played_at DESC)`);
  }

  private normalizeTrack(row: any): Track {
    return {
      id: Number(row.id),
      file_path: String(row.file_path),
      folder: String(row.folder ?? ""),
      filename: String(row.filename),
      title: String(row.title),
      artist: String(row.artist ?? "Unknown Artist"),
      album: String(row.album ?? "Unknown Album"),
      track_number: row.track_number !== null && row.track_number !== undefined ? Number(row.track_number) : null,
      year: row.year !== null && row.year !== undefined ? Number(row.year) : null,
      genre: row.genre ?? null,
      duration: Number(row.duration ?? 0),
      file_size: Number(row.file_size ?? 0),
      mime_type: String(row.mime_type ?? "audio/mpeg"),
      cover_key: row.cover_key ?? null,
      mtime_ms: Number(row.mtime_ms ?? 0),
      play_count: Number(row.play_count ?? 0),
      last_played_at: row.last_played_at ? new Date(row.last_played_at).toISOString() : null,
      is_liked: Boolean(row.is_liked),
      liked_at: row.liked_at ? new Date(row.liked_at).toISOString() : null,
      created_at: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    };
  }

  async getTrackMapByPath(): Promise<Map<string, { id: number; mtime_ms: number; file_size: number }>> {
    const rows = await this.sql.unsafe("SELECT id, file_path, mtime_ms, file_size FROM tracks");
    const map = new Map<string, { id: number; mtime_ms: number; file_size: number }>();
    for (const r of rows as any[]) {
      map.set(String(r.file_path), {
        id: Number(r.id),
        mtime_ms: Number(r.mtime_ms),
        file_size: Number(r.file_size),
      });
    }
    return map;
  }

  async upsertTrack(input: UpsertTrackInput): Promise<Track> {
    const rows = await this.sql.unsafe(
      `
      INSERT INTO tracks (
        file_path, folder, filename, title, artist, album,
        track_number, year, genre, duration, file_size, mime_type, cover_key, mtime_ms
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      ON CONFLICT (file_path) DO UPDATE SET
        folder = EXCLUDED.folder,
        filename = EXCLUDED.filename,
        title = EXCLUDED.title,
        artist = EXCLUDED.artist,
        album = EXCLUDED.album,
        track_number = EXCLUDED.track_number,
        year = EXCLUDED.year,
        genre = EXCLUDED.genre,
        duration = EXCLUDED.duration,
        file_size = EXCLUDED.file_size,
        mime_type = EXCLUDED.mime_type,
        cover_key = EXCLUDED.cover_key,
        mtime_ms = EXCLUDED.mtime_ms
      RETURNING *
      `,
      [
        input.file_path,
        input.folder,
        input.filename,
        input.title,
        input.artist,
        input.album,
        input.track_number,
        input.year,
        input.genre,
        input.duration,
        input.file_size,
        input.mime_type,
        input.cover_key,
        input.mtime_ms,
      ]
    );
    return this.normalizeTrack((rows as any[])[0]);
  }

  async deleteTracksByIds(ids: number[]): Promise<void> {
    for (const id of ids) {
      await this.sql.unsafe("DELETE FROM tracks WHERE id = $1", [id]);
    }
  }

  async deleteTrack(id: number): Promise<Track | null> {
    const existing = await this.getTrackById(id);
    if (!existing) return null;
    await this.sql.unsafe("DELETE FROM tracks WHERE id = $1", [id]);
    return existing;
  }

  async getTrackById(id: number): Promise<Track | null> {
    const rows = await this.sql.unsafe("SELECT * FROM tracks WHERE id = $1", [id]);
    const row = (rows as any[])[0];
    return row ? this.normalizeTrack(row) : null;
  }

  async getTracksByIds(ids: number[]): Promise<Track[]> {
    if (ids.length === 0) return [];
    const results: Track[] = [];
    for (const id of ids) {
      const t = await this.getTrackById(id);
      if (t) results.push(t);
    }
    return results;
  }

  async listTracks(options: {
    search?: string;
    folder?: string;
    recursive?: boolean;
    liked?: boolean;
    sort?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ tracks: Track[]; total: number }> {
    const conditions: string[] = [];
    const params: any[] = [];
    let pIdx = 1;

    if (options.search && options.search.trim()) {
      const q = `%${options.search.trim().toLowerCase()}%`;
      conditions.push(
        `(LOWER(title) LIKE $${pIdx} OR LOWER(artist) LIKE $${pIdx + 1} OR LOWER(album) LIKE $${pIdx + 2} OR LOWER(folder) LIKE $${pIdx + 3} OR LOWER(filename) LIKE $${pIdx + 4})`
      );
      params.push(q, q, q, q, q);
      pIdx += 5;
    }

    if (options.folder !== undefined && options.folder !== null) {
      if (options.recursive) {
        if (options.folder === "") {
          // all folders
        } else {
          conditions.push(`(folder = $${pIdx} OR folder LIKE $${pIdx + 1})`);
          params.push(options.folder, `${options.folder}/%`);
          pIdx += 2;
        }
      } else {
        conditions.push(`folder = $${pIdx}`);
        params.push(options.folder);
        pIdx += 1;
      }
    }

    if (options.liked) {
      conditions.push(this.dialect === "postgres" ? `is_liked = TRUE` : `is_liked = 1`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    let orderBy = "ORDER BY LOWER(artist) ASC, LOWER(album) ASC, COALESCE(track_number, 9999) ASC, LOWER(title) ASC";
    switch (options.sort) {
      case "title":
        orderBy = "ORDER BY LOWER(title) ASC";
        break;
      case "recent":
        orderBy = "ORDER BY created_at DESC, id DESC";
        break;
      case "played":
        orderBy = "ORDER BY play_count DESC, last_played_at DESC";
        break;
      case "liked":
        orderBy = "ORDER BY liked_at DESC, LOWER(title) ASC";
        break;
      case "folder":
        orderBy = "ORDER BY LOWER(folder) ASC, COALESCE(track_number, 9999) ASC, LOWER(filename) ASC";
        break;
    }

    const countRows = await this.sql.unsafe(`SELECT COUNT(*) AS cnt FROM tracks ${where}`, params);
    const total = Number((countRows as any[])[0]?.cnt ?? 0);

    const limit = Math.min(Math.max(options.limit ?? 500, 1), 2000);
    const offset = Math.max(options.offset ?? 0, 0);

    const rows = await this.sql.unsafe(
      `SELECT * FROM tracks ${where} ${orderBy} LIMIT $${pIdx} OFFSET $${pIdx + 1}`,
      [...params, limit, offset]
    );

    return {
      tracks: (rows as any[]).map((r) => this.normalizeTrack(r)),
      total,
    };
  }

  async getRecentlyPlayed(limit = 12): Promise<Track[]> {
    const rows = await this.sql.unsafe(
      `SELECT * FROM tracks WHERE last_played_at IS NOT NULL ORDER BY last_played_at DESC LIMIT $1`,
      [limit]
    );
    return (rows as any[]).map((r) => this.normalizeTrack(r));
  }

  async getTopPlayed(limit = 12): Promise<Track[]> {
    const rows = await this.sql.unsafe(
      `SELECT * FROM tracks WHERE play_count > 0 ORDER BY play_count DESC, last_played_at DESC LIMIT $1`,
      [limit]
    );
    return (rows as any[]).map((r) => this.normalizeTrack(r));
  }

  async getAlbums(limit = 20): Promise<
    Array<{ album: string; artist: string; track_count: number; cover_key: string | null; year: number | null }>
  > {
    const rows = await this.sql.unsafe(
      `
      SELECT
        album,
        MIN(artist) AS artist,
        COUNT(*) AS track_count,
        MAX(cover_key) AS cover_key,
        MAX(year) AS year
      FROM tracks
      GROUP BY album
      ORDER BY COUNT(*) DESC, LOWER(album) ASC
      LIMIT $1
      `,
      [limit]
    );
    return (rows as any[]).map((r) => ({
      album: String(r.album),
      artist: String(r.artist),
      track_count: Number(r.track_count),
      cover_key: r.cover_key ?? null,
      year: r.year ? Number(r.year) : null,
    }));
  }

  async getFolderSummaries(): Promise<FolderSummary[]> {
    const rows = await this.sql.unsafe(
      `
      SELECT
        folder,
        COUNT(*) AS track_count,
        COALESCE(SUM(duration), 0) AS total_duration,
        MAX(cover_key) AS cover_key
      FROM tracks
      GROUP BY folder
      ORDER BY LOWER(folder) ASC
      `
    );
    return (rows as any[]).map((r) => ({
      folder: String(r.folder ?? ""),
      track_count: Number(r.track_count),
      total_duration: Number(r.total_duration ?? 0),
      cover_key: r.cover_key ?? null,
    }));
  }

  async toggleLike(trackId: number): Promise<Track | null> {
    const track = await this.getTrackById(trackId);
    if (!track) return null;
    const nextLiked = !track.is_liked;
    const now = nextLiked ? new Date().toISOString() : null;
    const likedVal = this.dialect === "postgres" ? nextLiked : nextLiked ? 1 : 0;
    const rows = await this.sql.unsafe(
      `UPDATE tracks SET is_liked = $1, liked_at = $2 WHERE id = $3 RETURNING *`,
      [likedVal, now, trackId]
    );
    return this.normalizeTrack((rows as any[])[0]);
  }

  async updateTrackMeta(
    trackId: number,
    updates: {
      title: string;
      artist: string;
      album: string;
      filename: string;
      file_path: string;
      folder?: string;
      mtime_ms?: number;
    }
  ): Promise<Track | null> {
    const existing = await this.getTrackById(trackId);
    if (!existing) return null;
    const rows = await this.sql.unsafe(
      `
      UPDATE tracks
      SET title = $1, artist = $2, album = $3, filename = $4, file_path = $5, folder = $6, mtime_ms = $7
      WHERE id = $8
      RETURNING *
      `,
      [
        updates.title,
        updates.artist,
        updates.album,
        updates.filename,
        updates.file_path,
        updates.folder ?? existing.folder,
        updates.mtime_ms ?? existing.mtime_ms,
        trackId,
      ]
    );
    return (rows as any[])[0] ? this.normalizeTrack((rows as any[])[0]) : null;
  }

  async recordPlay(trackId: number, outputMode: "web" | "alsa"): Promise<void> {
    const now = new Date().toISOString();
    await this.sql.unsafe(
      `UPDATE tracks SET play_count = play_count + 1, last_played_at = $1 WHERE id = $2`,
      [now, trackId]
    );
    await this.sql.unsafe(
      `INSERT INTO play_history (track_id, output_mode, played_at) VALUES ($1, $2, $3)`,
      [trackId, outputMode, now]
    );
  }

  async getLibraryStats(): Promise<{
    total_tracks: number;
    total_duration: number;
    total_size: number;
    liked_count: number;
    folder_count: number;
    playlist_count: number;
  }> {
    const tRows = await this.sql.unsafe(
      `
      SELECT
        COUNT(*) AS total_tracks,
        COALESCE(SUM(duration), 0) AS total_duration,
        COALESCE(SUM(file_size), 0) AS total_size,
        SUM(CASE WHEN ${this.dialect === "postgres" ? "is_liked = TRUE" : "is_liked = 1"} THEN 1 ELSE 0 END) AS liked_count,
        COUNT(DISTINCT folder) AS folder_count
      FROM tracks
      `
    );
    const pRows = await this.sql.unsafe(`SELECT COUNT(*) AS playlist_count FROM playlists`);
    const t = (tRows as any[])[0] ?? {};
    const p = (pRows as any[])[0] ?? {};
    return {
      total_tracks: Number(t.total_tracks ?? 0),
      total_duration: Number(t.total_duration ?? 0),
      total_size: Number(t.total_size ?? 0),
      liked_count: Number(t.liked_count ?? 0),
      folder_count: Number(t.folder_count ?? 0),
      playlist_count: Number(p.playlist_count ?? 0),
    };
  }

  // ==================== PLAYLISTS ====================

  async getAllPlaylists(): Promise<Playlist[]> {
    const rows = await this.sql.unsafe(
      `
      SELECT
        p.*,
        COUNT(pt.id) AS track_count,
        COALESCE(SUM(t.duration), 0) AS total_duration
      FROM playlists p
      LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
      LEFT JOIN tracks t ON t.id = pt.track_id
      GROUP BY p.id
      ORDER BY p.updated_at DESC, p.id DESC
      `
    );

    const playlists: Playlist[] = [];
    for (const r of rows as any[]) {
      const coverRows = await this.sql.unsafe(
        `
        SELECT DISTINCT t.cover_key
        FROM playlist_tracks pt
        JOIN tracks t ON t.id = pt.track_id
        WHERE pt.playlist_id = $1 AND t.cover_key IS NOT NULL
        LIMIT 4
        `,
        [Number(r.id)]
      );
      playlists.push({
        id: Number(r.id),
        name: String(r.name),
        description: String(r.description ?? ""),
        cover_key: r.cover_key ?? null,
        created_at: new Date(r.created_at).toISOString(),
        updated_at: new Date(r.updated_at).toISOString(),
        track_count: Number(r.track_count ?? 0),
        total_duration: Number(r.total_duration ?? 0),
        cover_keys: (coverRows as any[]).map((c) => String(c.cover_key)),
      });
    }
    return playlists;
  }

  async getPlaylistById(id: number): Promise<Playlist | null> {
    const rows = await this.sql.unsafe(`SELECT * FROM playlists WHERE id = $1`, [id]);
    const r = (rows as any[])[0];
    if (!r) return null;
    const tracks = await this.getPlaylistTracks(id);
    const coverKeys = Array.from(new Set(tracks.map((t) => t.cover_key).filter(Boolean) as string[])).slice(0, 4);
    return {
      id: Number(r.id),
      name: String(r.name),
      description: String(r.description ?? ""),
      cover_key: r.cover_key ?? null,
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString(),
      track_count: tracks.length,
      total_duration: tracks.reduce((sum, t) => sum + t.duration, 0),
      cover_keys: coverKeys,
    };
  }

  async createPlaylist(name: string, description = ""): Promise<Playlist> {
    const now = new Date().toISOString();
    const rows = await this.sql.unsafe(
      `INSERT INTO playlists (name, description, created_at, updated_at) VALUES ($1, $2, $3, $4) RETURNING *`,
      [name.trim(), description.trim(), now, now]
    );
    const r = (rows as any[])[0];
    return {
      id: Number(r.id),
      name: String(r.name),
      description: String(r.description ?? ""),
      cover_key: r.cover_key ?? null,
      created_at: new Date(r.created_at).toISOString(),
      updated_at: new Date(r.updated_at).toISOString(),
      track_count: 0,
      total_duration: 0,
      cover_keys: [],
    };
  }

  async updatePlaylist(id: number, name: string, description = ""): Promise<Playlist | null> {
    const now = new Date().toISOString();
    const rows = await this.sql.unsafe(
      `UPDATE playlists SET name = $1, description = $2, updated_at = $3 WHERE id = $4 RETURNING *`,
      [name.trim(), description.trim(), now, id]
    );
    if ((rows as any[]).length === 0) return null;
    return this.getPlaylistById(id);
  }

  async deletePlaylist(id: number): Promise<boolean> {
    const existing = await this.getPlaylistById(id);
    if (!existing) return false;
    await this.sql.unsafe(`DELETE FROM playlists WHERE id = $1`, [id]);
    return true;
  }

  async getPlaylistTracks(playlistId: number): Promise<PlaylistTrackRow[]> {
    const rows = await this.sql.unsafe(
      `
      SELECT t.*, pt.position, pt.added_at
      FROM playlist_tracks pt
      JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = $1
      ORDER BY pt.position ASC, pt.added_at ASC
      `,
      [playlistId]
    );
    return (rows as any[]).map((r) => ({
      ...this.normalizeTrack(r),
      position: Number(r.position ?? 0),
      added_at: new Date(r.added_at).toISOString(),
    }));
  }

  async addTrackToPlaylist(playlistId: number, trackId: number): Promise<boolean> {
    const maxRows = await this.sql.unsafe(
      `SELECT COALESCE(MAX(position), -1) AS max_pos FROM playlist_tracks WHERE playlist_id = $1`,
      [playlistId]
    );
    const nextPos = Number((maxRows as any[])[0]?.max_pos ?? -1) + 1;
    const now = new Date().toISOString();
    try {
      await this.sql.unsafe(
        `INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES ($1, $2, $3, $4) ON CONFLICT (playlist_id, track_id) DO NOTHING`,
        [playlistId, trackId, nextPos, now]
      );
      await this.sql.unsafe(`UPDATE playlists SET updated_at = $1 WHERE id = $2`, [now, playlistId]);
      return true;
    } catch {
      return false;
    }
  }

  async removeTrackFromPlaylist(playlistId: number, trackId: number): Promise<void> {
    const now = new Date().toISOString();
    await this.sql.unsafe(
      `DELETE FROM playlist_tracks WHERE playlist_id = $1 AND track_id = $2`,
      [playlistId, trackId]
    );
    await this.sql.unsafe(`UPDATE playlists SET updated_at = $1 WHERE id = $2`, [now, playlistId]);
  }

  async reorderPlaylistTracks(playlistId: number, orderedTrackIds: number[]): Promise<PlaylistTrackRow[]> {
    const now = new Date().toISOString();
    for (let i = 0; i < orderedTrackIds.length; i++) {
      await this.sql.unsafe(
        `UPDATE playlist_tracks SET position = $1 WHERE playlist_id = $2 AND track_id = $3`,
        [i, playlistId, Number(orderedTrackIds[i])]
      );
    }
    await this.sql.unsafe(`UPDATE playlists SET updated_at = $1 WHERE id = $2`, [now, playlistId]);
    return this.getPlaylistTracks(playlistId);
  }

  async getSetting<T = any>(key: string): Promise<T | null> {
    try {
      const rows = await this.sql.unsafe(`SELECT value FROM app_settings WHERE key = $1`, [key]);
      const raw = (rows as any[])[0]?.value;
      if (typeof raw !== "string") return null;
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setSetting(key: string, value: unknown): Promise<void> {
    const now = new Date().toISOString();
    const serialized = JSON.stringify(value);
    await this.sql.unsafe(
      `
      INSERT INTO app_settings (key, value, updated_at)
      VALUES ($1, $2, $3)
      ON CONFLICT (key) DO UPDATE SET
        value = EXCLUDED.value,
        updated_at = EXCLUDED.updated_at
      `,
      [key, serialized, now]
    );
  }

  private shuffleArray<T>(items: T[]): T[] {
    const arr = items.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = arr[i]!;
      arr[i] = arr[j]!;
      arr[j] = tmp;
    }
    return arr;
  }

  async getRandomNonstopTracks(
    source: NonstopSource = "playlists",
    excludeKeys?: string[]
  ): Promise<{
    playlist: Playlist | null;
    sourceKey: string | null;
    label: string;
    tracks: Track[];
    cycleReset: boolean;
    resolvedSource: NonstopSource;
  }> {
    const cleanExclude = (excludeKeys || []).filter((k) => typeof k === "string" && k.length > 0);
    const excludeSet = new Set(cleanExclude);
    const lastKey = cleanExclude.length > 0 ? cleanExclude[cleanExclude.length - 1]! : null;

    if (source === "playlists") {
      const all = (await this.getAllPlaylists()).filter((p) => (p.track_count ?? 0) > 0);
      if (all.length > 0) {
        let cycleReset = false;
        let candidates = all.filter((p) => !excludeSet.has(`pl:${p.id}`));
        if (candidates.length === 0) {
          cycleReset = true;
          candidates = lastKey && all.length > 1 ? all.filter((p) => `pl:${p.id}` !== lastKey) : all;
        }
        const chosen = candidates[Math.floor(Math.random() * candidates.length)]!;
        const tracks = await this.getPlaylistTracks(chosen.id);
        if (tracks.length > 0) {
          return {
            playlist: chosen,
            sourceKey: `pl:${chosen.id}`,
            label: chosen.name,
            tracks,
            cycleReset,
            resolvedSource: "playlists",
          };
        }
      }
      // Fallback to folders if no custom playlists exist
      return this.getRandomNonstopTracks("folders", excludeKeys);
    }

    if (source === "folders") {
      const folders = (await this.getFolderSummaries()).filter((f) => f.track_count > 0);
      if (folders.length > 0) {
        let cycleReset = false;
        let candidates = folders.filter((f) => !excludeSet.has(`dir:${f.folder}`));
        if (candidates.length === 0) {
          cycleReset = true;
          candidates = lastKey && folders.length > 1 ? folders.filter((f) => `dir:${f.folder}` !== lastKey) : folders;
        }
        const chosen = candidates[Math.floor(Math.random() * candidates.length)]!;
        const { tracks } = await this.listTracks({ folder: chosen.folder, recursive: false, sort: "folder", limit: 500 });
        if (tracks.length > 0) {
          return {
            playlist: null,
            sourceKey: `dir:${chosen.folder}`,
            label: chosen.folder ? `Folder: ${chosen.folder}` : "Folder: Root (music/)",
            tracks,
            cycleReset,
            resolvedSource: "folders",
          };
        }
      }
      // Fallback to all library tracks
      return this.getRandomNonstopTracks("all", excludeKeys);
    }

    if (source === "liked") {
      const { tracks } = await this.listTracks({ liked: true, limit: 1000 });
      if (tracks.length > 0) {
        return {
          playlist: null,
          sourceKey: "liked",
          label: "Liked Songs Mix",
          tracks: this.shuffleArray(tracks),
          cycleReset: true,
          resolvedSource: "liked",
        };
      }
      // Fallback to all songs if no liked songs yet
      return this.getRandomNonstopTracks("all", excludeKeys);
    }

    // source === "all"
    const { tracks } = await this.listTracks({ limit: 1000 });
    const shuffled = this.shuffleArray(tracks).slice(0, 150);
    return {
      playlist: null,
      sourceKey: "all",
      label: "All Songs Mix",
      tracks: shuffled,
      cycleReset: true,
      resolvedSource: "all",
    };
  }

  async getRandomPlaylistWithTracks(
    excludePlaylistIds?: number | number[] | null
  ): Promise<{
    playlist: Playlist | null;
    tracks: Track[];
    cycleReset: boolean;
  }> {
    const excludeList = Array.isArray(excludePlaylistIds)
      ? excludePlaylistIds.filter((id) => Number.isFinite(id))
      : typeof excludePlaylistIds === "number" && Number.isFinite(excludePlaylistIds)
        ? [excludePlaylistIds]
        : [];
    const res = await this.getRandomNonstopTracks(
      "playlists",
      excludeList.map((id) => `pl:${id}`)
    );
    return {
      playlist: res.playlist,
      tracks: res.tracks,
      cycleReset: res.cycleReset,
    };
  }

  async setPlaylistCover(playlistId: number, coverKey: string | null): Promise<Playlist | null> {
    const now = new Date().toISOString();
    const rows = await this.sql.unsafe(
      `UPDATE playlists SET cover_key = $1, updated_at = $2 WHERE id = $3 RETURNING id`,
      [coverKey, now, playlistId]
    );
    if ((rows as any[]).length === 0) return null;
    return this.getPlaylistById(playlistId);
  }
}

export const db = new Database();
