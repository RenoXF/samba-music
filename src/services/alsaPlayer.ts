import fs from "fs";
import { config } from "../config";
import { db } from "../db";
import type { AlsaDeviceInfo, AlsaPlayerState, RepeatMode, Track } from "../types";
import { scanner } from "./scanner";

type StateListener = (state: AlsaPlayerState) => void;

class AlsaPlayer {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private socket: any = null;
  private socketBuffer = "";
  private connecting = false;
  private listeners = new Set<StateListener>();
  private lastPositionBroadcast = 0;
  private pendingStartSeek: number | null = null;
  private ignoreNextEof = false;

  private playerBinary: string | null = null;
  private device: string = config.alsaDevice;
  private error: string | null = null;
  private status: "stopped" | "playing" | "paused" = "stopped";
  private queue: Track[] = [];
  private currentIndex = -1;
  private position = 0;
  private duration = 0;
  private volume = 80;
  private muted = false;
  private shuffle = false;
  private repeat: RepeatMode = "off";
  private autoNonstop = true;
  private currentPlaylistId: number | null = null;
  private currentPlaylistName: string | null = null;
  private playedIndicesInQueue = new Set<number>();
  private consecutiveErrors = 0;

  constructor() {
    this.detectPlayer();
  }

  private detectPlayer(): void {
    const mpv = Bun.which("mpv");
    if (mpv) {
      this.playerBinary = mpv;
      this.error = null;
    } else {
      this.playerBinary = null;
      this.error = "mpv tidak ditemukan. Install di DietPi: sudo apt update && sudo apt install -y mpv alsa-utils";
    }
  }

  getState(): AlsaPlayerState {
    return {
      available: Boolean(this.playerBinary),
      playerBinary: this.playerBinary,
      error: this.error,
      device: this.device,
      status: this.status,
      currentTrack: this.currentIndex >= 0 && this.currentIndex < this.queue.length ? this.queue[this.currentIndex]! : null,
      queue: this.queue,
      currentIndex: this.currentIndex,
      position: Math.round(this.position * 10) / 10,
      duration: Math.round(this.duration * 10) / 10,
      volume: Math.round(this.volume),
      muted: this.muted,
      shuffle: this.shuffle,
      repeat: this.repeat,
      autoNonstop: this.autoNonstop,
      currentPlaylistId: this.currentPlaylistId,
      currentPlaylistName: this.currentPlaylistName,
    };
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(force = true): void {
    const now = Date.now();
    if (!force && now - this.lastPositionBroadcast < 500) return;
    this.lastPositionBroadcast = now;
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // ignore listener errors
      }
    }
  }

  async listDevices(): Promise<AlsaDeviceInfo[]> {
    const devices: AlsaDeviceInfo[] = [
      { id: "default", label: "ALSA Default Output (default)", card: -1, device: -1 },
    ];

    const aplay = Bun.which("aplay");
    if (!aplay) return devices;

    try {
      const proc = Bun.spawn([aplay, "-l"], { stdout: "pipe", stderr: "ignore" });
      const text = await new Response(proc.stdout).text();
      await proc.exited;

      // Example line: "card 0: PCH [HDA Intel PCH], device 0: ALC269VC Analog [ALC269VC Analog]"
      const regex = /^card\s+(\d+):\s+([^\[]+)\[([^\]]+)\],\s+device\s+(\d+):\s+([^\[]+)\[([^\]]+)\]/gm;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        const card = parseInt(match[1]!, 10);
        const cardName = match[3]!.trim();
        const dev = parseInt(match[4]!, 10);
        const devName = match[6]!.trim();
        devices.push({
          id: `plughw:${card},${dev}`,
          label: `Card ${card}: ${cardName} — ${devName} (plughw:${card},${dev})`,
          card,
          device: dev,
        });
      }
    } catch {
      // ignore if aplay fails
    }

    return devices;
  }

  async setDevice(newDevice: string): Promise<AlsaPlayerState> {
    const cleaned = (newDevice || "default").trim();
    if (cleaned === this.device) return this.getState();

    const wasPlaying = this.status === "playing";
    const wasPaused = this.status === "paused";
    const resumeTrack = this.getState().currentTrack;
    const resumePos = this.position;

    this.device = cleaned;
    await this.shutdownProcess();

    if (resumeTrack && (wasPlaying || wasPaused)) {
      await this.loadCurrentTrack(resumePos, wasPaused);
    } else {
      this.emit(true);
    }
    return this.getState();
  }

  private async ensureMpvRunning(): Promise<void> {
    this.detectPlayer();
    if (!this.playerBinary) {
      throw new Error(this.error || "mpv is not installed");
    }

    if (this.proc && this.socket) return;
    if (this.connecting) {
      for (let i = 0; i < 40 && this.connecting; i++) {
        await Bun.sleep(50);
      }
      if (this.socket) return;
    }

    this.connecting = true;
    try {
      await this.shutdownProcess();

      try {
        if (fs.existsSync(config.mpvSocketPath)) {
          fs.unlinkSync(config.mpvSocketPath);
        }
      } catch {
        // ignore
      }

      const args = [
        this.playerBinary,
        "--no-video",
        "--idle=yes",
        "--really-quiet",
        "--audio-display=no",
        "--ao=alsa",
        `--volume=${Math.round(this.volume)}`,
        `--mute=${this.muted ? "yes" : "no"}`,
        `--input-ipc-server=${config.mpvSocketPath}`,
      ];

      if (this.device && this.device !== "default") {
        args.push(`--audio-device=alsa/${this.device}`);
      }

      this.proc = Bun.spawn(args, {
        stdout: "ignore",
        stderr: "pipe",
        onExit: (_proc, exitCode) => {
          this.proc = null;
          this.socket = null;
          if (exitCode !== 0 && this.status === "playing") {
            this.status = "stopped";
            this.error = `mpv keluar dengan kode ${exitCode}. Cek konfigurasi ALSA device (${this.device}).`;
            this.emit(true);
          }
        },
      });

      // Wait for UNIX socket file to appear
      let ready = false;
      for (let i = 0; i < 50; i++) {
        if (fs.existsSync(config.mpvSocketPath)) {
          ready = true;
          break;
        }
        await Bun.sleep(50);
      }

      if (!ready) {
        throw new Error("Gagal memulai mpv IPC socket. Pastikan ALSA & mpv berjalan normal.");
      }

      await this.connectSocket();
      this.error = null;
    } finally {
      this.connecting = false;
    }
  }

  private async connectSocket(): Promise<void> {
    this.socketBuffer = "";
    const self = this;
    this.socket = await Bun.connect({
      unix: config.mpvSocketPath,
      socket: {
        data(_sock, chunk) {
          self.socketBuffer += Buffer.from(chunk).toString("utf8");
          let nlIdx: number;
          while ((nlIdx = self.socketBuffer.indexOf("\n")) !== -1) {
            const line = self.socketBuffer.slice(0, nlIdx).trim();
            self.socketBuffer = self.socketBuffer.slice(nlIdx + 1);
            if (line) self.handleMpvMessage(line);
          }
        },
        close() {
          self.socket = null;
        },
        error(_sock, err) {
          console.warn("[ALSA/mpv] socket error:", err.message);
        },
      },
    });

    this.sendCommand(["observe_property", 1, "time-pos"]);
    this.sendCommand(["observe_property", 2, "duration"]);
    this.sendCommand(["observe_property", 3, "pause"]);
    this.sendCommand(["observe_property", 4, "volume"]);
    this.sendCommand(["observe_property", 5, "mute"]);
  }

  private sendCommand(command: any[]): void {
    if (!this.socket) return;
    try {
      this.socket.write(JSON.stringify({ command }) + "\n");
    } catch (err) {
      console.warn("[ALSA/mpv] failed sending IPC command:", err);
    }
  }

  private handleMpvMessage(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.event === "property-change") {
      if (msg.name === "time-pos" && typeof msg.data === "number") {
        this.position = msg.data;
        this.emit(false);
      } else if (msg.name === "duration" && typeof msg.data === "number") {
        this.duration = msg.data;
        this.emit(true);
      } else if (msg.name === "pause" && typeof msg.data === "boolean") {
        if (this.status !== "stopped") {
          this.status = msg.data ? "paused" : "playing";
          this.emit(true);
        }
      } else if (msg.name === "volume" && typeof msg.data === "number") {
        this.volume = Math.max(0, Math.min(100, msg.data));
        this.emit(true);
      } else if (msg.name === "mute" && typeof msg.data === "boolean") {
        this.muted = msg.data;
        this.emit(true);
      }
    } else if (msg.event === "file-loaded") {
      this.consecutiveErrors = 0;
      if (this.pendingStartSeek !== null && this.pendingStartSeek > 0) {
        this.sendCommand(["seek", this.pendingStartSeek, "absolute"]);
        this.pendingStartSeek = null;
      }
      this.emit(true);
    } else if (msg.event === "end-file") {
      if (this.ignoreNextEof) {
        this.ignoreNextEof = false;
        return;
      }
      if (msg.reason === "eof") {
        void this.handleTrackEnded();
      } else if (msg.reason === "error") {
        this.consecutiveErrors++;
        if (this.autoNonstop && this.consecutiveErrors <= 5) {
          console.warn(`[ALSA] Skipping unreadable track (${this.consecutiveErrors}/5) in 24/7 nonstop mode`);
          void this.handleTrackEnded();
        } else {
          this.error = "Gagal memutar file di ALSA speaker.";
          this.status = "stopped";
          this.emit(true);
        }
      }
    }
  }

  private async handleTrackEnded(): Promise<void> {
    if (this.queue.length === 0) {
      if (this.autoNonstop) {
        await this.playRandomPlaylist();
        return;
      }
      this.status = "stopped";
      this.position = 0;
      this.emit(true);
      return;
    }

    if (this.repeat === "one") {
      await this.loadCurrentTrack(0, false);
      return;
    }

    if (this.shuffle && this.queue.length > 1) {
      this.playedIndicesInQueue.add(this.currentIndex);
      const unplayed: number[] = [];
      for (let i = 0; i < this.queue.length; i++) {
        if (!this.playedIndicesInQueue.has(i)) unplayed.push(i);
      }
      if (unplayed.length > 0) {
        this.currentIndex = unplayed[Math.floor(Math.random() * unplayed.length)]!;
        await this.loadCurrentTrack(0, false);
        return;
      }
      // Entire current playlist has been played in shuffle mode
      if (this.autoNonstop && this.repeat !== "all") {
        await this.playRandomPlaylist();
        return;
      }
      this.playedIndicesInQueue.clear();
      let nextIdx = this.currentIndex;
      while (nextIdx === this.currentIndex) {
        nextIdx = Math.floor(Math.random() * this.queue.length);
      }
      this.currentIndex = nextIdx;
      await this.loadCurrentTrack(0, false);
      return;
    }

    if (this.currentIndex + 1 < this.queue.length) {
      this.currentIndex++;
      await this.loadCurrentTrack(0, false);
    } else if (this.repeat === "all") {
      this.currentIndex = 0;
      await this.loadCurrentTrack(0, false);
    } else if (this.autoNonstop) {
      await this.playRandomPlaylist();
    } else {
      this.status = "stopped";
      this.position = 0;
      this.emit(true);
    }
  }

  async playRandomPlaylist(): Promise<AlsaPlayerState> {
    const picked = await db.getRandomPlaylistWithTracks(this.currentPlaylistId);
    if (picked.tracks.length === 0) {
      this.status = "stopped";
      this.position = 0;
      this.emit(true);
      return this.getState();
    }
    const list = this.shuffle ? [...picked.tracks].sort(() => Math.random() - 0.5) : picked.tracks;
    this.queue = list;
    this.currentIndex = 0;
    this.playedIndicesInQueue = new Set([0]);
    this.currentPlaylistId = picked.playlist?.id ?? null;
    this.currentPlaylistName = picked.playlist?.name ?? "Random Library Mix";
    console.log(`[ALSA 24/7] Switching to random playlist: "${this.currentPlaylistName}" (${list.length} tracks)`);
    await this.loadCurrentTrack(0, false);
    return this.getState();
  }

  private async loadCurrentTrack(startPosition = 0, startPaused = false): Promise<void> {
    const track = this.queue[this.currentIndex];
    if (!track) return;

    const fullPath = scanner.resolveSafePath(track.file_path);
    if (!fs.existsSync(fullPath)) {
      this.error = `File tidak ditemukan: ${track.file_path}`;
      this.emit(true);
      return;
    }

    await this.ensureMpvRunning();

    this.position = startPosition;
    this.duration = track.duration || 0;
    this.pendingStartSeek = startPosition > 0 ? startPosition : null;
    this.status = startPaused ? "paused" : "playing";
    this.error = null;

    this.sendCommand(["loadfile", fullPath, "replace"]);
    this.sendCommand(["set_property", "pause", startPaused]);
    this.sendCommand(["set_property", "volume", this.volume]);
    this.sendCommand(["set_property", "mute", this.muted]);

    await db.recordPlay(track.id, "alsa").catch(() => {});
    this.emit(true);
  }

  async playQueue(
    trackIds: number[],
    startIndex = 0,
    startPosition = 0,
    meta?: { playlistId?: number | null; playlistName?: string | null }
  ): Promise<AlsaPlayerState> {
    const tracks = await db.getTracksByIds(trackIds);
    if (tracks.length === 0) {
      throw new Error("Antrean lagu kosong");
    }
    this.queue = tracks;
    this.currentIndex = Math.max(0, Math.min(startIndex, tracks.length - 1));
    this.playedIndicesInQueue = new Set([this.currentIndex]);
    this.consecutiveErrors = 0;
    this.currentPlaylistId = meta?.playlistId ?? null;
    this.currentPlaylistName = meta?.playlistName ?? null;
    await this.loadCurrentTrack(startPosition, false);
    return this.getState();
  }

  async appendToQueue(trackId: number): Promise<AlsaPlayerState> {
    const track = await db.getTrackById(trackId);
    if (!track) throw new Error("Lagu tidak ditemukan");
    this.queue.push(track);
    if (this.currentIndex === -1) {
      this.currentIndex = 0;
      await this.loadCurrentTrack(0, false);
    } else {
      this.emit(true);
    }
    return this.getState();
  }

  async pause(): Promise<AlsaPlayerState> {
    if (!this.socket || this.status === "stopped") return this.getState();
    this.sendCommand(["set_property", "pause", true]);
    this.status = "paused";
    this.emit(true);
    return this.getState();
  }

  async resume(): Promise<AlsaPlayerState> {
    if (this.status === "stopped" && this.queue.length > 0) {
      if (this.currentIndex < 0) this.currentIndex = 0;
      await this.loadCurrentTrack(this.position, false);
      return this.getState();
    }
    if (!this.socket) return this.getState();
    this.sendCommand(["set_property", "pause", false]);
    this.status = "playing";
    this.emit(true);
    return this.getState();
  }

  async togglePlayPause(): Promise<AlsaPlayerState> {
    if (this.status === "playing") return this.pause();
    return this.resume();
  }

  async stop(): Promise<AlsaPlayerState> {
    if (this.socket) {
      this.ignoreNextEof = true;
      this.sendCommand(["stop"]);
    }
    this.status = "stopped";
    this.position = 0;
    this.emit(true);
    return this.getState();
  }

  async next(): Promise<AlsaPlayerState> {
    if (this.queue.length === 0) return this.getState();
    if (this.shuffle && this.queue.length > 1) {
      let nextIdx = this.currentIndex;
      while (nextIdx === this.currentIndex) {
        nextIdx = Math.floor(Math.random() * this.queue.length);
      }
      this.currentIndex = nextIdx;
    } else {
      this.currentIndex = (this.currentIndex + 1) % this.queue.length;
    }
    await this.loadCurrentTrack(0, false);
    return this.getState();
  }

  async prev(): Promise<AlsaPlayerState> {
    if (this.queue.length === 0) return this.getState();
    if (this.position > 4) {
      await this.seek(0);
      return this.getState();
    }
    this.currentIndex = (this.currentIndex - 1 + this.queue.length) % this.queue.length;
    await this.loadCurrentTrack(0, false);
    return this.getState();
  }

  async seek(seconds: number): Promise<AlsaPlayerState> {
    const clamped = Math.max(0, Math.min(seconds, this.duration || seconds));
    this.position = clamped;
    if (this.socket) {
      this.sendCommand(["seek", clamped, "absolute"]);
    }
    this.emit(true);
    return this.getState();
  }

  async setVolume(vol: number): Promise<AlsaPlayerState> {
    this.volume = Math.max(0, Math.min(100, Math.round(vol)));
    if (this.volume > 0 && this.muted) {
      this.muted = false;
      if (this.socket) this.sendCommand(["set_property", "mute", false]);
    }
    if (this.socket) {
      this.sendCommand(["set_property", "volume", this.volume]);
    }
    this.emit(true);
    return this.getState();
  }

  async setMute(muted: boolean): Promise<AlsaPlayerState> {
    this.muted = muted;
    if (this.socket) {
      this.sendCommand(["set_property", "mute", muted]);
    }
    this.emit(true);
    return this.getState();
  }

  setShuffle(enabled: boolean): AlsaPlayerState {
    this.shuffle = enabled;
    this.emit(true);
    return this.getState();
  }

  setRepeat(mode: RepeatMode): AlsaPlayerState {
    this.repeat = mode;
    this.emit(true);
    return this.getState();
  }

  setAutoNonstop(enabled: boolean): AlsaPlayerState {
    this.autoNonstop = enabled;
    this.emit(true);
    return this.getState();
  }

  handleTrackUpdated(updated: Track): void {
    let changed = false;
    for (let i = 0; i < this.queue.length; i++) {
      if (this.queue[i]!.id === updated.id) {
        this.queue[i] = updated;
        changed = true;
      }
    }
    if (changed) this.emit(true);
  }

  async handleTrackDeleted(trackId: number): Promise<void> {
    const idx = this.queue.findIndex((t) => t.id === trackId);
    if (idx === -1) return;
    const wasCurrent = idx === this.currentIndex;
    this.queue.splice(idx, 1);
    if (this.queue.length === 0) {
      this.currentIndex = -1;
      await this.stop();
    } else if (wasCurrent) {
      this.currentIndex = Math.min(this.currentIndex, this.queue.length - 1);
      if (this.status === "playing") {
        await this.loadCurrentTrack(0, false);
      } else {
        await this.stop();
      }
    } else if (idx < this.currentIndex) {
      this.currentIndex--;
      this.emit(true);
    } else {
      this.emit(true);
    }
  }

  async shutdownProcess(): Promise<void> {
    if (this.socket) {
      try {
        this.socket.end();
      } catch {
        // ignore
      }
      this.socket = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    try {
      if (fs.existsSync(config.mpvSocketPath)) {
        fs.unlinkSync(config.mpvSocketPath);
      }
    } catch {
      // ignore
    }
  }
}

export const alsaPlayer = new AlsaPlayer();
