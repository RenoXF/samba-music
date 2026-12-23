(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ==================== APP STATE ====================
  const state = {
    view: "home",
    viewParam: "",
    searchQuery: "",
    sort: "artist",
    outputMode: localStorage.getItem("sambafy_output") === "alsa" ? "alsa" : "web",
    playlists: [],
    health: null,
    alsa: {
      available: false,
      device: "default",
      status: "stopped",
      currentTrack: null,
      queue: [],
      currentIndex: -1,
      position: 0,
      duration: 0,
      volume: 80,
      muted: false,
      shuffle: false,
      repeat: "off",
      autoNonstop: true,
      currentPlaylistId: null,
      currentPlaylistName: null,
      error: null,
    },
    alsaDevices: [],
    // Local Browser Player state
    web: {
      queue: [],
      currentIndex: -1,
      status: "stopped",
      position: 0,
      duration: 0,
      volume: Number(localStorage.getItem("sambafy_vol") ?? 80),
      muted: false,
      shuffle: false,
      repeat: "off",
      autoNonstop: localStorage.getItem("sambafy_nonstop") !== "false",
      currentPlaylistId: null,
      currentPlaylistName: null,
      playedIndices: new Set(),
      consecutiveErrors: 0,
    },
    isSeeking: false,
    uploadFiles: [],
    allFolders: [""],
    currentViewTracks: [],
    downloadCaps: null,
    downloadJobs: [],
    downloadPreview: null,
    ws: null,
  };

  const audioEl = $("#web-audio");
  audioEl.volume = state.web.volume / 100;

  // ==================== UTILITIES ====================
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function cleanMusicTitle(str) {
    return String(str ?? "")
      .replace(/^\s*(?:y2mate\.com|\d*\s*x2download\.app|downloadlagu\w*\.[a-z]+)\s*[-–—_:]+\s*/i, "")
      .replace(/\s*[\(\[\{]\s*\d{2,4}\s*k?bps\s*[\)\]\}]/gi, "")
      .replace(/\s*[\(\[\{]\s*(?:(?:official|music|musik|lyric|lyrics|lirik|fan|hd|hq|4k|full|live|audio|video|mv|m\/v|visualizer|clip|only|karaoke|ncs\s*release|remastered(?:\s*\d{4})?|prod\.?[^)\]\}]*)\s*)+[\)\]\}]/gi, "")
      .replace(/\s*[_|]\s*(official|music\s*video|lyrics?|lirik|audio|hd|4k).*$/i, "")
      .replace(/\s*-\s*(official\s*(music\s*)?(video|audio|lyric\s*video)|lyrics?|lirik)\s*$/i, "")
      .replace(/\s*[\(\[\{]\s*1\s*[\)\]\}](?=\s*$)/g, "")
      .replace(/[🎵🎶🎧]+/g, "")
      .replace(/\s{2,}/g, " ")
      .replace(/^[\s\-_|]+|[\s\-_|]+$/g, "")
      .trim();
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
    return `${m}:${String(rem).padStart(2, "0")}`;
  }

  function formatTotalDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h} jam ${m} mnt`;
    return `${m} menit`;
  }

  function formatBytes(bytes) {
    if (!bytes) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let val = bytes;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i++;
    }
    return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function coverImgHtml(coverKey, fallbackIcon = "music") {
    if (coverKey) {
      return `<img src="/api/covers/${encodeURIComponent(coverKey)}" alt="" loading="lazy" />`;
    }
    if (fallbackIcon === "folder") {
      return `<svg viewBox="0 0 24 24" width="38" height="38" fill="none" stroke="currentColor" stroke-width="1.6" style="color:#1db954"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" style="color:#777"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>`;
  }

  function toast(message, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("#toast-container").appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  async function api(url, options = {}) {
    const headers = options.body instanceof FormData ? {} : { "Content-Type": "application/json" };
    const res = await fetch(url, {
      ...options,
      headers: { ...headers, ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  // ==================== ACTIVE PLAYER HELPERS ====================
  function getActivePlayer() {
    if (state.outputMode === "alsa") {
      return {
        status: state.alsa.status,
        currentTrack: state.alsa.currentTrack,
        queue: state.alsa.queue || [],
        currentIndex: state.alsa.currentIndex ?? -1,
        position: state.alsa.position || 0,
        duration: state.alsa.duration || state.alsa.currentTrack?.duration || 0,
        volume: state.alsa.volume ?? 80,
        muted: Boolean(state.alsa.muted),
        shuffle: Boolean(state.alsa.shuffle),
        repeat: state.alsa.repeat || "off",
        autoNonstop: state.alsa.autoNonstop !== false,
        currentPlaylistId: state.alsa.currentPlaylistId ?? null,
        currentPlaylistName: state.alsa.currentPlaylistName ?? null,
      };
    }
    const track =
      state.web.currentIndex >= 0 && state.web.currentIndex < state.web.queue.length
        ? state.web.queue[state.web.currentIndex]
        : null;
    return {
      status: state.web.status,
      currentTrack: track,
      queue: state.web.queue,
      currentIndex: state.web.currentIndex,
      position: state.web.position,
      duration: state.web.duration || track?.duration || 0,
      volume: state.web.volume,
      muted: state.web.muted,
      shuffle: state.web.shuffle,
      repeat: state.web.repeat,
      autoNonstop: state.web.autoNonstop,
      currentPlaylistId: state.web.currentPlaylistId,
      currentPlaylistName: state.web.currentPlaylistName,
    };
  }

  function renderPlayerBar() {
    const p = getActivePlayer();
    const track = p.currentTrack;

    $("#player-title").textContent = track ? track.title : "Belum ada lagu diputar";
    $("#player-artist").textContent = track
      ? `${track.artist}${track.album ? " • " + track.album : ""}`
      : "Pilih lagu dari library Samba";
    $("#player-cover").innerHTML = track ? coverImgHtml(track.cover_key) : coverImgHtml(null);

    const likeBtn = $("#btn-player-like");
    likeBtn.disabled = !track;
    likeBtn.classList.toggle("liked", Boolean(track?.is_liked));

    const isPlaying = p.status === "playing";
    $("#icon-play").classList.toggle("hidden", isPlaying);
    $("#icon-pause").classList.toggle("hidden", !isPlaying);

    $("#btn-shuffle").classList.toggle("active", p.shuffle);
    $("#btn-repeat").classList.toggle("active", p.repeat !== "off");
    $("#btn-repeat").title = `Repeat: ${p.repeat}`;
    $("#repeat-one-badge").classList.toggle("hidden", p.repeat !== "one");
    const nonstopBtn = $("#btn-nonstop");
    if (nonstopBtn) {
      nonstopBtn.classList.toggle("active", Boolean(p.autoNonstop));
      nonstopBtn.title = p.autoNonstop
        ? "24/7 Nonstop AKTIF — otomatis putar random playlist saat antrean habis"
        : "24/7 Nonstop NONAKTIF — berhenti saat antrean habis";
    }

    if (!state.isSeeking) {
      const dur = p.duration || 0;
      const pos = Math.min(p.position || 0, dur || p.position || 0);
      $("#seek-slider").max = dur > 0 ? dur : 100;
      $("#seek-slider").value = dur > 0 ? pos : 0;
      $("#time-current").textContent = formatDuration(pos);
      $("#time-duration").textContent = formatDuration(dur);
    }

    $("#volume-slider").value = p.muted ? 0 : p.volume;
    $("#icon-vol-on").classList.toggle("hidden", p.muted || p.volume === 0);
    $("#icon-vol-off").classList.toggle("hidden", !(p.muted || p.volume === 0));

    // Output mode indicators
    const isAlsa = state.outputMode === "alsa";
    $("#btn-output-switcher").classList.toggle("alsa-active", isAlsa);
    $("#output-switch-label").textContent = isAlsa ? "DietPi ALSA" : "Web";
    $("#topbar-output-pill").classList.toggle("alsa-active", isAlsa);
    $("#topbar-output-text").textContent = isAlsa
      ? `Speaker ALSA (${state.alsa.device})`
      : "Web Browser";

    $("#opt-output-web").classList.toggle("active", !isAlsa);
    $("#opt-output-alsa").classList.toggle("active", isAlsa);
    $("#alsa-device-status").textContent = state.alsa.available
      ? `Siap (${state.alsa.device}) — ${state.alsa.status}`
      : state.alsa.error || "mpv belum terinstall di DietPi";

    // Highlight active playing row in table
    const playingId = track ? String(track.id) : null;
    $$(".track-row").forEach((row) => {
      row.classList.toggle("playing", row.dataset.trackId === playingId);
    });

    if (!$("#queue-drawer").classList.contains("hidden")) {
      renderQueueDrawer();
    }

    updateMediaSession(track, isPlaying);
  }

  function updateMediaSession(track, isPlaying) {
    if (!("mediaSession" in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork: track.cover_key
          ? [{ src: `${location.origin}/api/covers/${encodeURIComponent(track.cover_key)}`, sizes: "512x512" }]
          : [],
      });
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
      navigator.mediaSession.setActionHandler("play", () => playerTogglePlay());
      navigator.mediaSession.setActionHandler("pause", () => playerTogglePlay());
      navigator.mediaSession.setActionHandler("previoustrack", () => playerPrev());
      navigator.mediaSession.setActionHandler("nexttrack", () => playerNext());
    } catch {
      // ignore unsupported MediaSession handlers
    }
  }

  // ==================== PLAYBACK ENGINE (DUAL: WEB + ALSA) ====================
  async function playTracks(tracks, startIndex = 0, startPosition = 0, meta = {}) {
    if (!tracks || tracks.length === 0) return;

    if (state.outputMode === "alsa") {
      if (!state.alsa.available) {
        toast("mpv belum terinstall di DietPi. Beralih ke Web Browser...", "error");
        await switchOutputMode("web", false);
      } else {
        try {
          const trackIds = tracks.map((t) => t.id);
          const res = await api("/api/alsa/play", {
            method: "POST",
            body: JSON.stringify({
              trackIds,
              startIndex,
              startPosition,
              playlistId: meta.playlistId ?? null,
              playlistName: meta.playlistName ?? null,
            }),
          });
          state.alsa = res;
          renderPlayerBar();
          return;
        } catch (err) {
          toast(`ALSA error: ${err.message}`, "error");
          return;
        }
      }
    }

    // Browser streaming mode
    state.web.queue = tracks.slice();
    state.web.currentIndex = Math.max(0, Math.min(startIndex, tracks.length - 1));
    state.web.playedIndices = new Set([state.web.currentIndex]);
    state.web.consecutiveErrors = 0;
    state.web.currentPlaylistId = meta.playlistId ?? null;
    state.web.currentPlaylistName = meta.playlistName ?? null;
    await loadWebTrack(startPosition, true);
  }

  async function playRandomPlaylist() {
    if (state.outputMode === "alsa") {
      try {
        const res = await api("/api/alsa/random-playlist", { method: "POST" });
        state.alsa = res;
        if (res.currentPlaylistName) {
          toast(`∞ 24/7 Nonstop (ALSA): Memutar "${res.currentPlaylistName}"`, "success");
        }
        renderPlayerBar();
      } catch (err) {
        toast(`Gagal memulai random playlist: ${err.message}`, "error");
      }
      return;
    }

    try {
      const ex = state.web.currentPlaylistId ? `?excludeId=${state.web.currentPlaylistId}` : "";
      const picked = await api(`/api/playlists/random${ex}`);
      if (!picked.tracks || picked.tracks.length === 0) {
        state.web.status = "stopped";
        renderPlayerBar();
        return;
      }
      const list = state.web.shuffle
        ? [...picked.tracks].sort(() => Math.random() - 0.5)
        : picked.tracks;
      const plName = picked.playlist?.name || "Random Library Mix";
      toast(`∞ 24/7 Nonstop: Memutar playlist "${plName}"`, "success");
      await playTracks(list, 0, 0, {
        playlistId: picked.playlist?.id ?? null,
        playlistName: plName,
      });
    } catch (err) {
      toast(`Gagal memuat random playlist: ${err.message}`, "error");
    }
  }

  async function playerToggleNonstop() {
    if (state.outputMode === "alsa") {
      const next = !state.alsa.autoNonstop;
      try {
        state.alsa = await api("/api/alsa/nonstop", {
          method: "POST",
          body: JSON.stringify({ enabled: next }),
        });
        toast(next ? "∞ Mode 24/7 Nonstop AKTIF (ALSA)" : "Mode 24/7 Nonstop dimatikan", "success");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    state.web.autoNonstop = !state.web.autoNonstop;
    localStorage.setItem("sambafy_nonstop", String(state.web.autoNonstop));
    toast(
      state.web.autoNonstop
        ? "∞ Mode 24/7 Nonstop AKTIF — otomatis lanjut ke random playlist"
        : "Mode 24/7 Nonstop dimatikan",
      "success"
    );
    renderPlayerBar();
  }

  async function loadWebTrack(startPosition = 0, autoPlay = true) {
    const track = state.web.queue[state.web.currentIndex];
    if (!track) return;
    state.web.position = startPosition;
    state.web.duration = track.duration || 0;
    audioEl.src = `/api/stream/${track.id}`;
    audioEl.currentTime = startPosition;
    if (autoPlay) {
      try {
        await audioEl.play();
        state.web.status = "playing";
        api(`/api/tracks/${track.id}/played`, {
          method: "POST",
          body: JSON.stringify({ outputMode: "web" }),
        }).catch(() => {});
      } catch (err) {
        state.web.status = "paused";
        toast("Klik tombol Play untuk memulai audio di browser", "info");
      }
    } else {
      state.web.status = "paused";
    }
    renderPlayerBar();
  }

  async function playerTogglePlay() {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/toggle", { method: "POST" });
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }

    if (state.web.queue.length === 0) {
      if (state.currentViewTracks.length > 0) {
        await playTracks(state.currentViewTracks, 0);
      }
      return;
    }

    if (audioEl.paused) {
      if (!audioEl.src) {
        await loadWebTrack(0, true);
      } else {
        await audioEl.play().catch(() => {});
        state.web.status = "playing";
      }
    } else {
      audioEl.pause();
      state.web.status = "paused";
    }
    renderPlayerBar();
  }

  async function playerNext() {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/next", { method: "POST" });
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }

    const q = state.web.queue;
    if (q.length === 0) return;
    if (state.web.shuffle && q.length > 1) {
      state.web.playedIndices.add(state.web.currentIndex);
      const unplayed = [];
      for (let i = 0; i < q.length; i++) {
        if (!state.web.playedIndices.has(i)) unplayed.push(i);
      }
      if (unplayed.length > 0) {
        state.web.currentIndex = unplayed[Math.floor(Math.random() * unplayed.length)];
        await loadWebTrack(0, true);
        return;
      }
      if (state.web.autoNonstop && state.web.repeat !== "all") {
        await playRandomPlaylist();
        return;
      }
      state.web.playedIndices.clear();
      let nextIdx = state.web.currentIndex;
      while (nextIdx === state.web.currentIndex) {
        nextIdx = Math.floor(Math.random() * q.length);
      }
      state.web.currentIndex = nextIdx;
    } else if (state.web.currentIndex + 1 < q.length) {
      state.web.currentIndex++;
    } else if (state.web.repeat === "all") {
      state.web.currentIndex = 0;
    } else if (state.web.autoNonstop) {
      await playRandomPlaylist();
      return;
    } else {
      state.web.currentIndex = 0;
    }
    state.web.playedIndices.add(state.web.currentIndex);
    await loadWebTrack(0, true);
  }

  async function playerPrev() {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/prev", { method: "POST" });
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }

    if (audioEl.currentTime > 4) {
      audioEl.currentTime = 0;
      return;
    }
    const q = state.web.queue;
    if (q.length === 0) return;
    state.web.currentIndex = (state.web.currentIndex - 1 + q.length) % q.length;
    await loadWebTrack(0, true);
  }

  async function playerSeek(seconds) {
    if (state.outputMode === "alsa") {
      state.alsa.position = seconds;
      try {
        state.alsa = await api("/api/alsa/seek", {
          method: "POST",
          body: JSON.stringify({ position: seconds }),
        });
      } catch {}
      renderPlayerBar();
      return;
    }
    audioEl.currentTime = seconds;
    state.web.position = seconds;
    renderPlayerBar();
  }

  async function playerSetVolume(vol) {
    const v = Math.max(0, Math.min(100, Number(vol)));
    if (state.outputMode === "alsa") {
      state.alsa.volume = v;
      state.alsa.muted = v === 0;
      renderPlayerBar();
      api("/api/alsa/volume", { method: "POST", body: JSON.stringify({ volume: v }) }).catch(() => {});
      return;
    }
    state.web.volume = v;
    state.web.muted = v === 0;
    audioEl.volume = v / 100;
    audioEl.muted = false;
    localStorage.setItem("sambafy_vol", String(v));
    renderPlayerBar();
  }

  async function playerToggleMute() {
    if (state.outputMode === "alsa") {
      const next = !state.alsa.muted;
      state.alsa = await api("/api/alsa/mute", { method: "POST", body: JSON.stringify({ muted: next }) });
      renderPlayerBar();
      return;
    }
    state.web.muted = !state.web.muted;
    audioEl.muted = state.web.muted;
    renderPlayerBar();
  }

  async function playerToggleShuffle() {
    if (state.outputMode === "alsa") {
      state.alsa = await api("/api/alsa/shuffle", {
        method: "POST",
        body: JSON.stringify({ enabled: !state.alsa.shuffle }),
      });
      renderPlayerBar();
      return;
    }
    state.web.shuffle = !state.web.shuffle;
    renderPlayerBar();
  }

  async function playerCycleRepeat() {
    const order = ["off", "all", "one"];
    const cur = getActivePlayer().repeat;
    const next = order[(order.indexOf(cur) + 1) % order.length];
    if (state.outputMode === "alsa") {
      state.alsa = await api("/api/alsa/repeat", { method: "POST", body: JSON.stringify({ mode: next }) });
      renderPlayerBar();
      return;
    }
    state.web.repeat = next;
    renderPlayerBar();
  }

  async function addToQueue(track) {
    if (state.outputMode === "alsa") {
      try {
        state.alsa = await api("/api/alsa/queue/add", {
          method: "POST",
          body: JSON.stringify({ trackId: track.id }),
        });
        toast(`Ditambahkan ke antrean ALSA: ${track.title}`, "success");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
      return;
    }
    state.web.queue.push(track);
    toast(`Ditambahkan ke antrean: ${track.title}`, "success");
    if (state.web.currentIndex === -1) {
      state.web.currentIndex = 0;
      await loadWebTrack(0, true);
    } else {
      renderPlayerBar();
    }
  }

  // Seamless handoff between Browser & DietPi ALSA Speaker!
  async function switchOutputMode(newMode, handoff = true) {
    if (newMode === state.outputMode) return;

    if (newMode === "alsa" && !state.alsa.available) {
      toast(state.alsa.error || "ALSA player (mpv) belum tersedia di server", "error");
      return;
    }

    if (newMode === "alsa") {
      const wasPlaying = state.web.status === "playing";
      const webQueue = state.web.queue.slice();
      const webIdx = state.web.currentIndex;
      const webPos = audioEl.currentTime || state.web.position || 0;

      // Pause browser audio
      audioEl.pause();
      state.web.status = "paused";
      state.outputMode = "alsa";
      localStorage.setItem("sambafy_output", "alsa");

      if (handoff && wasPlaying && webQueue.length > 0 && webIdx >= 0) {
        try {
          state.alsa = await api("/api/alsa/play", {
            method: "POST",
            body: JSON.stringify({
              trackIds: webQueue.map((t) => t.id),
              startIndex: webIdx,
              startPosition: webPos,
            }),
          });
          toast("Output dipindah ke Speaker DietPi (ALSA)", "success");
        } catch (err) {
          toast(`Gagal pindah ke ALSA: ${err.message}`, "error");
        }
      } else {
        toast("Mode output: Speaker DietPi (ALSA)", "success");
      }
    } else {
      const alsaPlaying = state.alsa.status === "playing";
      const alsaQueue = (state.alsa.queue || []).slice();
      const alsaIdx = state.alsa.currentIndex ?? -1;
      const alsaPos = state.alsa.position || 0;

      if (alsaPlaying) {
        api("/api/alsa/pause", { method: "POST" }).catch(() => {});
      }
      state.outputMode = "web";
      localStorage.setItem("sambafy_output", "web");

      if (handoff && alsaPlaying && alsaQueue.length > 0 && alsaIdx >= 0) {
        state.web.queue = alsaQueue;
        state.web.currentIndex = alsaIdx;
        await loadWebTrack(alsaPos, true);
        toast("Output dipindah ke Web Browser", "success");
      } else {
        toast("Mode output: Web Browser", "success");
      }
    }

    renderPlayerBar();
  }

  // HTML5 Audio Events
  audioEl.addEventListener("timeupdate", () => {
    state.web.position = audioEl.currentTime || 0;
    if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
      state.web.duration = audioEl.duration;
    }
    if (state.outputMode === "web") renderPlayerBar();
  });

  audioEl.addEventListener("loadedmetadata", () => {
    state.web.consecutiveErrors = 0;
    if (Number.isFinite(audioEl.duration)) {
      state.web.duration = audioEl.duration;
      if (state.outputMode === "web") renderPlayerBar();
    }
  });

  audioEl.addEventListener("error", () => {
    if (state.outputMode !== "web" || state.web.status !== "playing") return;
    state.web.consecutiveErrors++;
    if (state.web.autoNonstop && state.web.consecutiveErrors <= 5) {
      setTimeout(() => playerNext(), 800);
    }
  });

  audioEl.addEventListener("ended", async () => {
    if (state.outputMode !== "web") return;
    if (state.web.repeat === "one") {
      audioEl.currentTime = 0;
      await audioEl.play().catch(() => {});
      return;
    }
    if (state.web.shuffle && state.web.queue.length > 1) {
      await playerNext();
      return;
    }
    if (state.web.currentIndex + 1 < state.web.queue.length) {
      state.web.currentIndex++;
      state.web.playedIndices.add(state.web.currentIndex);
      await loadWebTrack(0, true);
    } else if (state.web.repeat === "all" && state.web.queue.length > 0) {
      state.web.currentIndex = 0;
      state.web.playedIndices = new Set([0]);
      await loadWebTrack(0, true);
    } else if (state.web.autoNonstop) {
      await playRandomPlaylist();
    } else {
      state.web.status = "stopped";
      renderPlayerBar();
    }
  });

  // ==================== WEBSOCKET REALTIME SYNC ====================
  function connectWs() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "alsa_state") {
          state.alsa = msg.data;
          renderPlayerBar();
        } else if (msg.type === "library_updated") {
          refreshHealth();
          refreshPlaylists();
          if (state.view !== "upload" && state.view !== "download") renderCurrentView();
        } else if (msg.type === "playlists_updated") {
          refreshPlaylists();
          if (state.view === "playlist") renderCurrentView();
        } else if (msg.type === "track_updated") {
          syncUpdatedTrack(msg.data);
        } else if (msg.type === "download_jobs") {
          state.downloadJobs = Array.isArray(msg.data) ? msg.data : [];
          updateDownloadBadge();
          if (state.view === "download") renderDownloadJobsList();
        } else if (msg.type === "download_update") {
          upsertDownloadJob(msg.data);
          updateDownloadBadge();
          if (state.view === "download") renderDownloadJobsList();
        }
      } catch {
        // ignore malformed message
      }
    };

    ws.onclose = () => {
      setTimeout(connectWs, 2500);
    };
  }

  function syncUpdatedTrack(updated) {
    if (!updated) return;
    const patchList = (list) => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        if (list[i].id === updated.id) list[i] = { ...list[i], ...updated };
      }
    };
    patchList(state.web.queue);
    patchList(state.alsa.queue);
    patchList(state.currentViewTracks);
    if (state.alsa.currentTrack?.id === updated.id) {
      state.alsa.currentTrack = { ...state.alsa.currentTrack, ...updated };
    }
    const rowBtn = $(`.track-row[data-track-id="${updated.id}"] .like-btn`);
    if (rowBtn) rowBtn.classList.toggle("liked", Boolean(updated.is_liked));
    renderPlayerBar();
    refreshHealth();
  }

  // ==================== NAVIGATION & VIEWS ====================
  async function navigate(view, param = "") {
    state.view = view;
    state.viewParam = param;
    closeMobileSidebar();

    $$(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.nav === view));
    $$(".playlist-nav-item").forEach((el) =>
      el.classList.toggle("active", view === "playlist" && String(el.dataset.playlistId) === String(param))
    );

    await renderCurrentView();
  }

  async function renderCurrentView() {
    const container = $("#view-container");
    try {
      if (state.view === "home") await renderHomeView(container);
      else if (state.view === "search") await renderSearchView(container);
      else if (state.view === "songs") await renderAllSongsView(container);
      else if (state.view === "folders") await renderFoldersView(container, state.viewParam || "");
      else if (state.view === "liked") await renderLikedView(container);
      else if (state.view === "playlists") await renderPlaylistsOverview(container);
      else if (state.view === "playlist") await renderPlaylistView(container, Number(state.viewParam));
      else if (state.view === "upload") await renderUploadView(container, state.viewParam || "");
      else if (state.view === "download") await renderDownloadView(container, state.viewParam || "");
    } catch (err) {
      container.innerHTML = `<div class="empty-state"><h3>Gagal memuat tampilan</h3><p>${escapeHtml(err.message)}</p></div>`;
    }
  }

  function greetingText() {
    const h = new Date().getHours();
    if (h < 11) return "Selamat Pagi";
    if (h < 15) return "Selamat Siang";
    if (h < 19) return "Selamat Sore";
    return "Selamat Malam";
  }

  function renderTrackTableHtml(tracks, opts = {}) {
    if (!tracks || tracks.length === 0) {
      return `<div class="empty-state"><h3>Belum ada lagu di sini</h3><p>Tambahkan lagu ke folder Samba <code>${escapeHtml(state.health?.musicDir || "/root/iamraf_share/music")}</code> atau upload langsung lewat menu Upload.</p></div>`;
    }

    const playingId = getActivePlayer().currentTrack?.id;
    const isPlaylist = Boolean(opts.playlistId);
    const rows = tracks
      .map((t, idx) => {
        const isPlaying = t.id === playingId;
        return `
          <tr class="track-row ${isPlaying ? "playing" : ""}" data-track-id="${t.id}" data-index="${idx}" ${isPlaylist ? 'draggable="true"' : ""}>
            <td class="track-num-col">${idx + 1}</td>
            <td>
              <div class="track-main">
                <div class="track-thumb">${coverImgHtml(t.cover_key)}</div>
                <div class="track-title-wrap">
                  <div class="track-title-text">${escapeHtml(t.title)}</div>
                  <div class="track-artist-text">${escapeHtml(t.artist)}</div>
                </div>
              </div>
            </td>
            <td class="track-album-col">${escapeHtml(t.album)}</td>
            <td class="track-folder-col"><span class="folder-chip">${escapeHtml(t.folder || "/")}</span></td>
            <td class="track-actions-col">
              ${
                isPlaylist
                  ? `<span class="pl-reorder-btns">
                      <button class="pl-reorder-btn" data-action="move-up" data-index="${idx}" ${idx === 0 ? "disabled" : ""} title="Pindah ke atas">↑</button>
                      <button class="pl-reorder-btn" data-action="move-down" data-index="${idx}" ${idx === tracks.length - 1 ? "disabled" : ""} title="Pindah ke bawah">↓</button>
                    </span>`
                  : ""
              }
              <button class="icon-btn like-btn ${t.is_liked ? "liked" : ""}" data-action="like" data-id="${t.id}" title="Like">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
              </button>
              <button class="icon-btn" data-action="menu" data-id="${t.id}" title="Opsi lainnya">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
              </button>
            </td>
            <td class="track-dur-col">${formatDuration(t.duration)}</td>
          </tr>
        `;
      })
      .join("");

    return `
      <table class="track-table" ${opts.playlistId ? `data-playlist-id="${opts.playlistId}"` : ""}>
        <thead>
          <tr>
            <th class="track-num-col">#</th>
            <th>Title</th>
            <th class="track-album-col">Album</th>
            <th class="track-folder-col">Folder</th>
            <th class="track-actions-col"></th>
            <th class="track-dur-col">⏱</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    `;
  }

  function bindTrackTableEvents(container, tracks, opts = {}) {
    state.currentViewTracks = tracks;
    $$(".track-row", container).forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        const idx = Number(row.dataset.index);
        playTracks(tracks, idx, 0, {
          playlistId: opts.playlistId ?? null,
          playlistName: opts.playlistName ?? null,
        });
      });
    });

    $$('[data-action="like"]', container).forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        await toggleLike(id);
      });
    });

    $$('[data-action="menu"]', container).forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = Number(btn.dataset.id);
        const track = tracks.find((t) => t.id === id);
        if (track) openTrackContextMenu(e, track, opts);
      });
    });

    if (opts.playlistId) {
      const reorderAndSave = async (fromIdx, toIdx) => {
        if (fromIdx === toIdx || toIdx < 0 || toIdx >= tracks.length) return;
        const copy = tracks.slice();
        const [moved] = copy.splice(fromIdx, 1);
        copy.splice(toIdx, 0, moved);
        await api(`/api/playlists/${opts.playlistId}/reorder`, {
          method: "PUT",
          body: JSON.stringify({ trackIds: copy.map((t) => t.id) }),
        });
        renderCurrentView();
      };

      $$('[data-action="move-up"]', container).forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.index);
          reorderAndSave(idx, idx - 1);
        });
      });

      $$('[data-action="move-down"]', container).forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const idx = Number(btn.dataset.index);
          reorderAndSave(idx, idx + 1);
        });
      });

      let dragSrcIdx = -1;
      $$(".track-row[draggable='true']", container).forEach((row) => {
        row.addEventListener("dragstart", (e) => {
          dragSrcIdx = Number(row.dataset.index);
          row.classList.add("dragging");
          e.dataTransfer?.setData("text/plain", String(dragSrcIdx));
        });
        row.addEventListener("dragend", () => {
          row.classList.remove("dragging");
          $$(".track-row.drag-over", container).forEach((r) => r.classList.remove("drag-over"));
        });
        row.addEventListener("dragover", (e) => {
          e.preventDefault();
          row.classList.add("drag-over");
        });
        row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
        row.addEventListener("drop", (e) => {
          e.preventDefault();
          row.classList.remove("drag-over");
          const targetIdx = Number(row.dataset.index);
          if (dragSrcIdx >= 0 && dragSrcIdx !== targetIdx) {
            reorderAndSave(dragSrcIdx, targetIdx);
          }
        });
      });
    }
  }

  async function renderHomeView(container) {
    const data = await api("/api/home");
    const missingBanner =
      state.health && !state.health.musicDirExists
        ? `<div class="notice-banner">Folder Samba <strong>${escapeHtml(state.health.musicDir)}</strong> belum ditemukan di server ini. Pastikan folder Samba sudah di-mount atau upload lagu untuk membuatnya otomatis.</div>`
        : "";

    const quickItems = [
      {
        title: "Liked Songs",
        art: `<div class="quick-card-art" style="background:linear-gradient(135deg,#450af5,#1db954);color:#fff">♥</div>`,
        onClick: "liked",
      },
      {
        title: `All Songs (${data.stats.total_tracks})`,
        art: `<div class="quick-card-art" style="background:linear-gradient(135deg,#1db954,#14532d);color:#000">♫</div>`,
        onClick: "songs",
      },
      ...data.playlists.slice(0, 4).map((pl) => ({
        title: pl.name,
        art: `<div class="quick-card-art">${coverImgHtml(pl.cover_key || pl.cover_keys?.[0])}</div>`,
        onClick: `playlist:${pl.id}`,
      })),
    ];

    const renderTrackCards = (list, sectionKey) =>
      `<div class="card-grid">
        ${list
          .map(
            (t, idx) => `
          <div class="media-card" data-play-section="${sectionKey}" data-idx="${idx}">
            <div class="media-card-art">
              ${coverImgHtml(t.cover_key)}
              <button class="card-play-fab" aria-label="Play">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div class="media-card-title">${escapeHtml(t.title)}</div>
            <div class="media-card-sub">${escapeHtml(t.artist)}</div>
          </div>`
          )
          .join("")}
      </div>`;

    const folderCards =
      data.folders.length > 0
        ? `
      <div class="section-heading">
        <h2>Samba Folders</h2>
        <button class="btn-secondary" data-jump="folders">Lihat semua</button>
      </div>
      <div class="card-grid">
        ${data.folders
          .map(
            (f) => `
          <div class="media-card" data-open-folder="${escapeHtml(f.folder)}">
            <div class="media-card-art">
              ${coverImgHtml(f.cover_key, "folder")}
              <button class="card-play-fab" data-play-folder="${escapeHtml(f.folder)}" aria-label="Play Folder">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div class="media-card-title">${escapeHtml(f.folder || "Root (music/)")}</div>
            <div class="media-card-sub">${f.track_count} lagu • ${formatTotalDuration(f.total_duration)}</div>
          </div>`
          )
          .join("")}
      </div>`
        : "";

    container.innerHTML = `
      ${missingBanner}
      <div class="section-heading">
        <h2>${greetingText()}</h2>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <button id="btn-home-radio" class="btn-primary" style="padding:7px 15px;font-size:12.5px">🎲 Radio 24/7 Nonstop</button>
          <span style="color:var(--text-secondary);font-size:13px">${data.stats.total_tracks} lagu • ${formatTotalDuration(data.stats.total_duration)} • ${formatBytes(data.stats.total_size)}</span>
        </div>
      </div>

      <div class="quick-grid">
        ${quickItems
          .map(
            (item) => `
          <div class="quick-card" data-quick="${escapeHtml(item.onClick)}">
            ${item.art}
            <div class="quick-card-title">${escapeHtml(item.title)}</div>
          </div>`
          )
          .join("")}
      </div>

      ${
        data.recentlyPlayed.length > 0
          ? `<div class="section-heading"><h2>Baru Saja Diputar</h2></div>${renderTrackCards(data.recentlyPlayed, "recent")}`
          : ""
      }

      ${
        data.topPlayed.length > 0
          ? `<div class="section-heading"><h2>Sering Diputar</h2></div>${renderTrackCards(data.topPlayed, "top")}`
          : ""
      }

      ${folderCards}

      ${
        data.recentAdded.length > 0
          ? `<div class="section-heading"><h2>Baru Ditambahkan</h2><button class="btn-secondary" data-jump="songs">Lihat semua</button></div>${renderTrackCards(data.recentAdded, "added")}`
          : `<div class="empty-state"><h3>Library masih kosong</h3><p>Masukkan file MP3/FLAC/M4A/WAV ke <code>${escapeHtml(state.health?.musicDir || "/root/iamraf_share/music")}</code> lalu klik <strong>Rescan Library</strong>, atau upload langsung lewat menu Upload.</p><div style="margin-top:16px"><button class="btn-primary" data-jump="upload">Upload Musik Sekarang</button></div></div>`
      }
    `;

    const sections = {
      recent: data.recentlyPlayed,
      top: data.topPlayed,
      added: data.recentAdded,
    };

    $("#btn-home-radio", container)?.addEventListener("click", () => playRandomPlaylist());

    $$("[data-quick]", container).forEach((el) => {
      el.addEventListener("click", () => {
        const target = el.dataset.quick;
        if (target.startsWith("playlist:")) navigate("playlist", target.split(":")[1]);
        else navigate(target);
      });
    });

    $$("[data-jump]", container).forEach((el) => {
      el.addEventListener("click", () => navigate(el.dataset.jump));
    });

    $$("[data-play-section]", container).forEach((el) => {
      el.addEventListener("click", () => {
        const list = sections[el.dataset.playSection] || [];
        playTracks(list, Number(el.dataset.idx));
      });
    });

    $$("[data-open-folder]", container).forEach((el) => {
      el.addEventListener("click", (e) => {
        const playBtn = e.target.closest("[data-play-folder]");
        const folderPath = el.dataset.openFolder;
        if (playBtn) {
          e.stopPropagation();
          playFolder(folderPath);
        } else {
          navigate("folders", folderPath);
        }
      });
    });
  }

  async function playFolder(folderPath, shuffle = false) {
    const res = await api(`/api/tracks?folder=${encodeURIComponent(folderPath)}&recursive=true&sort=folder`);
    if (res.tracks.length === 0) {
      toast("Tidak ada lagu di folder ini", "info");
      return;
    }
    let list = res.tracks;
    if (shuffle) list = [...list].sort(() => Math.random() - 0.5);
    await playTracks(list, 0);
  }

  async function renderSearchView(container) {
    const q = state.searchQuery.trim();
    const res = q
      ? await api(`/api/tracks?search=${encodeURIComponent(q)}&limit=300`)
      : { tracks: [], total: 0 };

    container.innerHTML = `
      <div class="section-heading">
        <h2>${q ? `Hasil pencarian "${escapeHtml(q)}" (${res.total})` : "Cari Musik di Samba"}</h2>
      </div>
      ${
        !q
          ? `<div class="empty-state"><h3>Ketik judul lagu, artis, album, atau nama folder</h3><p>Gunakan kotak pencarian di atas (shortcut keyboard: <code>/</code>)</p></div>`
          : renderTrackTableHtml(res.tracks)
      }
    `;
    if (q) bindTrackTableEvents(container, res.tracks);
  }

  async function renderAllSongsView(container) {
    const res = await api(`/api/tracks?sort=${encodeURIComponent(state.sort)}&limit=1000`);
    const totalDur = res.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);

    container.innerHTML = `
      <div class="hero-header">
        <div class="hero-art">
          <svg viewBox="0 0 24 24" width="68" height="68" fill="#000"><path d="M12 3v10.55c-.59-.34-1.27-.55-2-.55-2.21 0-4 1.79-4 4s1.79 4 4 4 4-1.79 4-4V7h4V3h-6z"/></svg>
        </div>
        <div class="hero-info">
          <div class="hero-type">Library</div>
          <h1 class="hero-title">All Songs</h1>
          <div class="hero-meta">${res.total} lagu • ${formatTotalDuration(totalDur)}</div>
        </div>
      </div>

      <div class="action-bar">
        <button id="btn-play-all" class="btn-primary">▶ Play All</button>
        <button id="btn-shuffle-all" class="btn-secondary">🔀 Shuffle</button>
        <select id="songs-sort" class="select-input" style="width:auto;margin-left:auto">
          <option value="artist" ${state.sort === "artist" ? "selected" : ""}>Urutkan: Artis & Album</option>
          <option value="title" ${state.sort === "title" ? "selected" : ""}>Urutkan: Judul A-Z</option>
          <option value="recent" ${state.sort === "recent" ? "selected" : ""}>Urutkan: Terbaru</option>
          <option value="played" ${state.sort === "played" ? "selected" : ""}>Urutkan: Sering Diputar</option>
          <option value="folder" ${state.sort === "folder" ? "selected" : ""}>Urutkan: Folder Samba</option>
        </select>
      </div>

      ${renderTrackTableHtml(res.tracks)}
    `;

    bindTrackTableEvents(container, res.tracks);
    $("#btn-play-all", container)?.addEventListener("click", () => playTracks(res.tracks, 0));
    $("#btn-shuffle-all", container)?.addEventListener("click", () => {
      const shuffled = [...res.tracks].sort(() => Math.random() - 0.5);
      playTracks(shuffled, 0);
    });
    $("#songs-sort", container)?.addEventListener("change", (e) => {
      state.sort = e.target.value;
      renderAllSongsView(container);
    });
  }

  async function renderFoldersView(container, currentPath) {
    const data = await api(`/api/folders?path=${encodeURIComponent(currentPath)}`);
    state.allFolders = data.allFolders || [""];

    const breadcrumbHtml = data.breadcrumbs
      .map(
        (b, i) => `
        ${i > 0 ? `<span style="color:var(--text-muted)">/</span>` : ""}
        <button class="breadcrumb-item ${i === data.breadcrumbs.length - 1 ? "current" : ""}" data-crumb="${escapeHtml(b.path)}">
          ${escapeHtml(b.name)}
        </button>`
      )
      .join("");

    const subfoldersHtml =
      data.subfolders.length > 0
        ? `
      <div class="section-heading"><h2>Subfolders</h2></div>
      <div class="card-grid" style="margin-bottom:24px">
        ${data.subfolders
          .map(
            (sf) => `
          <div class="media-card" data-open-folder="${escapeHtml(sf.path)}">
            <div class="media-card-art">
              ${coverImgHtml(sf.cover_key, "folder")}
              <button class="card-play-fab" data-play-folder="${escapeHtml(sf.path)}" aria-label="Play Folder">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              </button>
            </div>
            <div class="media-card-title">${escapeHtml(sf.name)}</div>
            <div class="media-card-sub">${sf.track_count} lagu</div>
          </div>`
          )
          .join("")}
      </div>`
        : "";

    container.innerHTML = `
      <div class="section-heading">
        <h2>Samba Folder Browser</h2>
      </div>
      <div class="breadcrumbs">${breadcrumbHtml}</div>

      <div class="action-bar">
        <button id="btn-play-folder" class="btn-primary" ${data.recursiveTrackCount === 0 ? "disabled" : ""}>
          ▶ Play Folder (${data.recursiveTrackCount})
        </button>
        <button id="btn-shuffle-folder" class="btn-secondary" ${data.recursiveTrackCount === 0 ? "disabled" : ""}>
          🔀 Shuffle Folder
        </button>
        <button id="btn-save-folder-pl" class="btn-secondary" ${data.recursiveTrackCount === 0 ? "disabled" : ""}>
          ＋ Simpan ke Playlist
        </button>
        <button id="btn-new-folder" class="btn-secondary">+ Folder Baru</button>
        <button id="btn-upload-here" class="btn-secondary">⬆ Upload ke Folder Ini</button>
      </div>

      ${subfoldersHtml}

      <div class="section-heading"><h2>Lagu di Folder Ini (${data.tracks.length})</h2></div>
      ${renderTrackTableHtml(data.tracks)}
    `;

    bindTrackTableEvents(container, data.tracks);

    $$("[data-crumb]", container).forEach((el) => {
      el.addEventListener("click", () => navigate("folders", el.dataset.crumb));
    });

    $$("[data-open-folder]", container).forEach((el) => {
      el.addEventListener("click", (e) => {
        const playBtn = e.target.closest("[data-play-folder]");
        const fp = el.dataset.openFolder;
        if (playBtn) {
          e.stopPropagation();
          playFolder(fp);
        } else {
          navigate("folders", fp);
        }
      });
    });

    $("#btn-play-folder", container)?.addEventListener("click", () => playFolder(currentPath, false));
    $("#btn-shuffle-folder", container)?.addEventListener("click", () => playFolder(currentPath, true));
    $("#btn-save-folder-pl", container)?.addEventListener("click", () => openSaveFolderToPlaylistModal(currentPath));
    $("#btn-upload-here", container)?.addEventListener("click", () => navigate("upload", currentPath));
    $("#btn-new-folder", container)?.addEventListener("click", () => openCreateFolderModal(currentPath));
  }

  async function renderLikedView(container) {
    const res = await api("/api/tracks?liked=true&sort=liked");
    const totalDur = res.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);

    container.innerHTML = `
      <div class="hero-header">
        <div class="hero-art liked-art">
          <svg viewBox="0 0 24 24" width="68" height="68" fill="#fff"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/></svg>
        </div>
        <div class="hero-info">
          <div class="hero-type">Playlist</div>
          <h1 class="hero-title">Liked Songs</h1>
          <div class="hero-meta">${res.total} lagu disukai • ${formatTotalDuration(totalDur)}</div>
        </div>
      </div>
      <div class="action-bar">
        <button id="btn-play-liked" class="btn-primary" ${res.tracks.length === 0 ? "disabled" : ""}>▶ Play</button>
        <button id="btn-shuffle-liked" class="btn-secondary" ${res.tracks.length === 0 ? "disabled" : ""}>🔀 Shuffle</button>
      </div>
      ${renderTrackTableHtml(res.tracks)}
    `;

    bindTrackTableEvents(container, res.tracks);
    $("#btn-play-liked", container)?.addEventListener("click", () => playTracks(res.tracks, 0));
    $("#btn-shuffle-liked", container)?.addEventListener("click", () => {
      playTracks([...res.tracks].sort(() => Math.random() - 0.5), 0);
    });
  }

  function playlistCardArtHtml(pl) {
    if (pl.cover_key) {
      return `<img src="/api/covers/${encodeURIComponent(pl.cover_key)}" alt="" loading="lazy" />`;
    }
    const covers = pl.cover_keys || [];
    if (covers.length >= 4) {
      return `<div class="mosaic-sm">${covers.slice(0, 4).map((k) => `<img src="/api/covers/${encodeURIComponent(k)}" alt="" loading="lazy" />`).join("")}</div>`;
    }
    if (covers.length >= 1) {
      return `<img src="/api/covers/${encodeURIComponent(covers[0])}" alt="" loading="lazy" />`;
    }
    return `<svg viewBox="0 0 24 24" width="44" height="44" fill="currentColor" style="color:#1db954"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>`;
  }

  async function renderPlaylistsOverview(container) {
    const playlists = await api("/api/playlists");
    state.playlists = playlists;

    container.innerHTML = `
      <div class="section-heading">
        <h2>Custom Playlists (${playlists.length})</h2>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button id="btn-overview-radio" class="btn-secondary">🎲 Putar Random 24/7</button>
          <button id="btn-overview-new-pl" class="btn-primary">＋ Buat Playlist Baru</button>
        </div>
      </div>
      ${
        playlists.length === 0
          ? `<div class="empty-state">
              <h3>Belum ada custom playlist</h3>
              <p>Buat playlist pilihanmu sendiri (misal: Santai Malam, Kerja Fokus, Roadtrip) lalu pilih lagu-lagu favoritmu sekaligus.</p>
              <div style="margin-top:18px"><button id="btn-empty-new-pl" class="btn-primary">＋ Buat Playlist Pertama</button></div>
            </div>`
          : `<div class="card-grid">
              ${playlists
                .map(
                  (pl) => `
                <div class="media-card" data-open-pl="${pl.id}">
                  <div class="media-card-art">
                    ${playlistCardArtHtml(pl)}
                    <button class="card-play-fab" data-play-pl="${pl.id}" aria-label="Play Playlist">
                      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                    </button>
                  </div>
                  <div class="media-card-title">${escapeHtml(pl.name)}</div>
                  <div class="media-card-sub">${pl.track_count || 0} lagu • ${formatTotalDuration(pl.total_duration)}</div>
                </div>`
                )
                .join("")}
            </div>`
      }
    `;

    $("#btn-overview-radio", container)?.addEventListener("click", () => playRandomPlaylist());
    $("#btn-overview-new-pl", container)?.addEventListener("click", () => openPlaylistModal());
    $("#btn-empty-new-pl", container)?.addEventListener("click", () => openPlaylistModal());

    $$("[data-open-pl]", container).forEach((card) => {
      card.addEventListener("click", async (e) => {
        const playBtn = e.target.closest("[data-play-pl]");
        const plId = Number(card.dataset.openPl);
        if (playBtn) {
          e.stopPropagation();
          const detail = await api(`/api/playlists/${plId}`);
          if (detail.tracks?.length) {
            playTracks(detail.tracks, 0, 0, { playlistId: detail.id, playlistName: detail.name });
          } else {
            toast("Playlist ini masih kosong", "info");
          }
        } else {
          navigate("playlist", String(plId));
        }
      });
    });
  }

  async function renderPlaylistView(container, playlistId) {
    const pl = await api(`/api/playlists/${playlistId}`);
    const covers = pl.cover_keys || [];
    let artHtml = `<svg viewBox="0 0 24 24" width="64" height="64" fill="#000"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>`;
    let artClass = "hero-art hero-art-editable";
    if (pl.cover_key) {
      artHtml = `<img src="/api/covers/${encodeURIComponent(pl.cover_key)}" style="width:100%;height:100%;object-fit:cover" alt="" />`;
    } else if (covers.length >= 4) {
      artClass = "hero-art hero-art-editable mosaic";
      artHtml = covers.slice(0, 4).map((k) => `<img src="/api/covers/${encodeURIComponent(k)}" alt="" />`).join("");
    } else if (covers.length >= 1) {
      artHtml = `<img src="/api/covers/${encodeURIComponent(covers[0])}" style="width:100%;height:100%;object-fit:cover" alt="" />`;
    }

    container.innerHTML = `
      <div class="hero-header">
        <div id="pl-cover-trigger" class="${artClass}" title="Klik untuk ganti cover custom playlist">
          ${artHtml}
          <div class="hero-art-overlay">
            <span>🖼 Ganti Cover</span>
          </div>
          <input id="pl-cover-input" type="file" accept="image/jpeg,image/png,image/webp" class="hidden" />
        </div>
        <div class="hero-info">
          <div class="hero-type">Custom Playlist</div>
          <h1 class="hero-title">${escapeHtml(pl.name)}</h1>
          ${pl.description ? `<p style="color:var(--text-secondary);margin-bottom:6px">${escapeHtml(pl.description)}</p>` : ""}
          <div class="hero-meta">${pl.tracks.length} lagu • ${formatTotalDuration(pl.total_duration)}</div>
        </div>
      </div>
      <div class="action-bar">
        <button id="btn-play-pl" class="btn-primary" ${pl.tracks.length === 0 ? "disabled" : ""}>▶ Play</button>
        <button id="btn-add-tracks-pl" class="btn-primary" style="background:#fff;color:#000">＋ Tambah Lagu</button>
        <button id="btn-shuffle-pl" class="btn-secondary" ${pl.tracks.length === 0 ? "disabled" : ""}>🔀 Shuffle</button>
        <button id="btn-edit-pl" class="btn-secondary">✏️ Edit Info</button>
        ${pl.cover_key ? `<button id="btn-reset-cover-pl" class="btn-secondary">Reset Cover</button>` : ""}
        <button id="btn-del-pl" class="btn-danger">Hapus Playlist</button>
      </div>
      ${
        pl.tracks.length === 0
          ? `<div class="empty-state">
              <h3>Playlist ini masih kosong</h3>
              <p>Klik tombol <strong>＋ Tambah Lagu</strong> di atas untuk mencari dan memilih banyak lagu sekaligus dari library Samba.</p>
            </div>`
          : renderTrackTableHtml(pl.tracks, { playlistId: pl.id })
      }
    `;

    if (pl.tracks.length > 0) {
      bindTrackTableEvents(container, pl.tracks, { playlistId: pl.id, playlistName: pl.name });
    }
    $("#btn-play-pl", container)?.addEventListener("click", () =>
      playTracks(pl.tracks, 0, 0, { playlistId: pl.id, playlistName: pl.name })
    );
    $("#btn-add-tracks-pl", container)?.addEventListener("click", () => openAddTracksToPlaylistModal(pl));
    $("#btn-shuffle-pl", container)?.addEventListener("click", () => {
      playTracks([...pl.tracks].sort(() => Math.random() - 0.5), 0, 0, {
        playlistId: pl.id,
        playlistName: pl.name,
      });
    });
    $("#btn-edit-pl", container)?.addEventListener("click", () => openPlaylistModal(pl));
    $("#btn-reset-cover-pl", container)?.addEventListener("click", async () => {
      await api(`/api/playlists/${pl.id}/cover`, { method: "DELETE" });
      toast("Cover playlist dikembalikan ke otomatis", "success");
      refreshPlaylists();
      renderCurrentView();
    });
    $("#btn-del-pl", container)?.addEventListener("click", async () => {
      if (!confirm(`Hapus playlist "${pl.name}"? (File lagu di Samba tidak ikut terhapus)`)) return;
      await api(`/api/playlists/${pl.id}`, { method: "DELETE" });
      toast("Playlist dihapus", "success");
      await refreshPlaylists();
      navigate("playlists");
    });

    const coverTrigger = $("#pl-cover-trigger", container);
    const coverInput = $("#pl-cover-input", container);
    coverTrigger.addEventListener("click", () => coverInput.click());
    coverInput.addEventListener("change", async () => {
      const file = coverInput.files?.[0];
      if (!file) return;
      const fd = new FormData();
      fd.append("cover", file);
      try {
        await api(`/api/playlists/${pl.id}/cover`, { method: "POST", body: fd });
        toast("Cover playlist diperbarui!", "success");
        await refreshPlaylists();
        renderCurrentView();
      } catch (err) {
        toast(`Gagal upload cover: ${err.message}`, "error");
      }
    });
  }

  async function renderUploadView(container, initialFolder = "") {
    const folderData = await api("/api/folders").catch(() => ({ allFolders: [""] }));
    state.allFolders = folderData.allFolders || [""];
    state.uploadFiles = [];

    container.innerHTML = `
      <div class="upload-panel">
        <div class="section-heading">
          <h2>Upload Musik ke Folder Samba</h2>
        </div>
        <p style="color:var(--text-secondary);margin-bottom:18px">
          File akan disimpan langsung ke <code>${escapeHtml(state.health?.musicDir || "/root/iamraf_share/music")}</code> dan otomatis di-index metadata + cover art-nya.
        </p>

        <div id="upload-dropzone" class="dropzone">
          <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.6" style="color:var(--accent);margin-bottom:10px"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
          <h3>Tarik & lepas file musik di sini</h3>
          <p style="color:var(--text-secondary);margin-top:6px">atau klik untuk memilih file (MP3, FLAC, WAV, M4A, OGG, OPUS, AAC)</p>
          <input id="upload-input" type="file" multiple accept="audio/*,.mp3,.flac,.wav,.ogg,.opus,.m4a,.aac,.wma" class="hidden" />
        </div>

        <div class="form-field">
          <label for="upload-folder-input">Folder Tujuan (kosongkan untuk root / ketik subfolder baru seperti <code>Pop/Indonesia</code>)</label>
          <input id="upload-folder-input" class="text-input" list="folder-suggestions" value="${escapeHtml(initialFolder)}" placeholder="Contoh: Rock/Classic atau kosong untuk root" />
          <datalist id="folder-suggestions">
            ${state.allFolders.map((f) => `<option value="${escapeHtml(f)}"></option>`).join("")}
          </datalist>
        </div>

        <div id="upload-file-list" class="upload-file-list"></div>

        <div class="action-bar" style="margin-top:20px">
          <button id="btn-start-upload" class="btn-primary" disabled>Upload File</button>
          <button id="btn-clear-upload" class="btn-secondary">Reset</button>
          <span id="upload-status" style="color:var(--text-secondary);font-size:13px"></span>
        </div>
      </div>
    `;

    const dropzone = $("#upload-dropzone", container);
    const input = $("#upload-input", container);
    const listEl = $("#upload-file-list", container);
    const startBtn = $("#btn-start-upload", container);
    const statusEl = $("#upload-status", container);

    const renderSelectedFiles = () => {
      startBtn.disabled = state.uploadFiles.length === 0;
      startBtn.textContent = state.uploadFiles.length > 0 ? `Upload ${state.uploadFiles.length} File` : "Upload File";
      listEl.innerHTML = state.uploadFiles
        .map(
          (f) => `<div class="upload-file-item"><span>${escapeHtml(f.name)}</span><span style="color:var(--text-secondary)">${formatBytes(f.size)}</span></div>`
        )
        .join("");
    };

    dropzone.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      state.uploadFiles = [...state.uploadFiles, ...Array.from(input.files || [])];
      input.value = "";
      renderSelectedFiles();
    });

    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      state.uploadFiles = [...state.uploadFiles, ...Array.from(e.dataTransfer?.files || [])];
      renderSelectedFiles();
    });

    $("#btn-clear-upload", container).addEventListener("click", () => {
      state.uploadFiles = [];
      statusEl.textContent = "";
      renderSelectedFiles();
    });

    startBtn.addEventListener("click", async () => {
      if (state.uploadFiles.length === 0) return;
      startBtn.disabled = true;
      statusEl.textContent = "Mengupload dan mengekstrak metadata...";
      const fd = new FormData();
      fd.append("folder", $("#upload-folder-input", container).value.trim());
      for (const f of state.uploadFiles) {
        fd.append("files", f);
      }
      try {
        const res = await api("/api/tracks/upload", { method: "POST", body: fd });
        toast(`Berhasil upload ${res.count} lagu!`, "success");
        if (res.errors?.length) {
          toast(`Sebagian gagal: ${res.errors[0]}`, "error");
        }
        state.uploadFiles = [];
        renderSelectedFiles();
        statusEl.textContent = `Selesai! ${res.count} lagu ditambahkan ke library.`;
        refreshHealth();
      } catch (err) {
        toast(`Upload gagal: ${err.message}`, "error");
        statusEl.textContent = `Error: ${err.message}`;
        startBtn.disabled = false;
      }
    });
  }

  // ==================== YOUTUBE DOWNLOAD VIEW ====================
  function upsertDownloadJob(job) {
    if (!job || !job.id) return;
    const prev = state.downloadJobs.find((j) => j.id === job.id);
    if (prev && prev.status !== "completed" && job.status === "completed") {
      toast(`Download selesai: ${job.title}`, "success");
    } else if (prev && prev.status !== "failed" && job.status === "failed") {
      toast(`Download gagal: ${job.error || job.title}`, "error");
    }
    const idx = state.downloadJobs.findIndex((j) => j.id === job.id);
    if (idx >= 0) state.downloadJobs[idx] = job;
    else state.downloadJobs.unshift(job);
  }

  function updateDownloadBadge() {
    const activeCount = state.downloadJobs.filter((j) =>
      ["queued", "downloading", "converting", "indexing"].includes(j.status)
    ).length;
    const badge = $("#sidebar-dl-count");
    if (!badge) return;
    badge.textContent = String(activeCount);
    badge.classList.toggle("hidden", activeCount === 0);
  }

  function renderDownloadJobsList() {
    const host = $("#dl-jobs-list");
    if (!host) return;
    if (!state.downloadJobs || state.downloadJobs.length === 0) {
      host.innerHTML = `<div class="empty-state" style="padding:36px 16px"><p>Belum ada riwayat download YouTube di sesi ini.</p></div>`;
      return;
    }

    host.innerHTML = state.downloadJobs
      .map((job) => {
        const isActive = ["queued", "downloading", "converting", "indexing"].includes(job.status);
        const canPlay = job.status === "completed" && Array.isArray(job.tracks) && job.tracks.length > 0;
        const pct = Math.max(0, Math.min(100, Number(job.progress || 0)));
        return `
          <div class="dl-job-card" data-job-id="${escapeHtml(job.id)}">
            <div class="dl-job-top">
              <div class="dl-job-info">
                <div class="dl-job-title">${escapeHtml(job.title)}</div>
                <div class="dl-job-sub">
                  ${job.artist ? `${escapeHtml(job.artist)} • ` : ""}
                  Folder: <strong>${escapeHtml(job.folder || "/")}</strong> • ${escapeHtml(job.format.toUpperCase())}
                </div>
              </div>
              <div class="dl-job-actions">
                <span class="dl-status-badge ${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
                ${canPlay ? `<button class="btn-primary" style="padding:6px 13px;font-size:12px" data-dl-play="${escapeHtml(job.id)}">▶ Putar</button>` : ""}
                ${isActive ? `<button class="btn-danger" style="padding:5px 11px;font-size:12px" data-dl-cancel="${escapeHtml(job.id)}">Batal</button>` : `<button class="icon-btn-sm" data-dl-remove="${escapeHtml(job.id)}" title="Hapus dari daftar">✕</button>`}
              </div>
            </div>
            <div class="dl-progress-track">
              <div class="dl-progress-fill ${job.status === "failed" ? "failed" : ""}" style="width:${pct}%"></div>
            </div>
            <div class="dl-job-sub">
              ${escapeHtml(job.error || job.message || "")}
            </div>
          </div>
        `;
      })
      .join("");

    $$("[data-dl-play]", host).forEach((btn) => {
      btn.addEventListener("click", () => {
        const job = state.downloadJobs.find((j) => j.id === btn.dataset.dlPlay);
        if (job?.tracks?.length) playTracks(job.tracks, 0);
      });
    });

    $$("[data-dl-cancel]", host).forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/yt/jobs/${encodeURIComponent(btn.dataset.dlCancel)}/cancel`, { method: "POST" }).catch(() => {});
      });
    });

    $$("[data-dl-remove]", host).forEach((btn) => {
      btn.addEventListener("click", async () => {
        await api(`/api/yt/jobs/${encodeURIComponent(btn.dataset.dlRemove)}`, { method: "DELETE" }).catch(() => {});
      });
    });
  }

  async function renderDownloadView(container, initialFolder = "") {
    const [statusRes, folderData] = await Promise.all([
      api("/api/yt/status"),
      api("/api/folders").catch(() => ({ allFolders: [""] })),
    ]);
    state.downloadCaps = statusRes;
    state.downloadJobs = statusRes.jobs || [];
    state.allFolders = folderData.allFolders || [""];
    state.downloadPreview = null;
    updateDownloadBadge();

    const defaultFolder = initialFolder || "YouTube";
    const missingBanner = !statusRes.available
      ? `
        <div class="notice-banner">
          <strong>Tool download belum lengkap di server (${escapeHtml(statusRes.missingTools.join(", "))}).</strong>
          Jalankan perintah ini di terminal DietPi agar fitur YouTube Download aktif:
          <div class="dl-code-box">${escapeHtml(statusRes.installHint)}</div>
        </div>`
      : "";

    container.innerHTML = `
      <div class="dl-panel">
        <div class="section-heading">
          <h2>Download Musik dari YouTube</h2>
        </div>

        <div class="dl-tool-pills">
          <span class="tool-pill ${statusRes.ytdlp ? "ok" : "missing"}">yt-dlp: ${statusRes.ytdlp ? "Siap" : "Belum terinstall"}</span>
          <span class="tool-pill ${statusRes.ffmpeg ? "ok" : "missing"}">ffmpeg: ${statusRes.ffmpeg ? "Siap" : "Belum terinstall"}</span>
        </div>

        ${missingBanner}

        <div class="dl-card">
          <form id="yt-download-form">
            <div class="form-field" style="margin-top:0">
              <label for="yt-url-input">Link YouTube / YouTube Music (Video atau Playlist)</label>
              <div class="dl-url-row">
                <input id="yt-url-input" class="text-input" type="url" required placeholder="https://www.youtube.com/watch?v=... atau https://music.youtube.com/..." />
                <button type="button" id="btn-yt-preview" class="btn-secondary">Cek Info</button>
              </div>
            </div>

            <div id="yt-preview-box" class="hidden"></div>

            <div class="form-field">
              <label for="yt-filename-input">Nama File / Judul Custom (opsional — kosongkan untuk pakai judul asli YouTube)</label>
              <div class="dl-url-row">
                <input id="yt-filename-input" class="text-input" placeholder="Contoh: Sheila On 7 - Dan (tanpa ekstensi .mp3)" />
                <button type="button" id="btn-yt-clean-name" class="btn-secondary" title="Hapus embel-embel seperti (Official Video), (Lyrics), dll.">✨ Bersihkan</button>
              </div>
            </div>

            <div class="dl-options-grid">
              <div class="form-field" style="margin-top:0">
                <label for="yt-folder-input">Simpan ke Folder Samba</label>
                <input id="yt-folder-input" class="text-input" list="yt-folder-list" value="${escapeHtml(defaultFolder)}" placeholder="Contoh: YouTube atau kosong (root)" />
                <datalist id="yt-folder-list">
                  <option value="YouTube"></option>
                  ${state.allFolders.map((f) => `<option value="${escapeHtml(f)}"></option>`).join("")}
                </datalist>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-format-select">Format Audio</label>
                <select id="yt-format-select" class="select-input">
                  <option value="mp3" selected>MP3 (Paling Kompatibel)</option>
                  <option value="m4a">M4A / AAC</option>
                  <option value="opus">OPUS (Ukuran Kecil)</option>
                  <option value="flac">FLAC (Lossless)</option>
                </select>
              </div>

              <div class="form-field" style="margin-top:0">
                <label for="yt-quality-select">Kualitas Audio</label>
                <select id="yt-quality-select" class="select-input">
                  <option value="0" selected>Terbaik (~320 kbps)</option>
                  <option value="192K">Tinggi (192 kbps)</option>
                  <option value="128K">Hemat (128 kbps)</option>
                </select>
              </div>
            </div>

            <label class="dl-checkbox-row">
              <input id="yt-playlist-check" type="checkbox" />
              <span>Download seluruh isi playlist jika link berupa YouTube Playlist</span>
            </label>

            <div class="action-bar" style="margin-top:18px;margin-bottom:0">
              <button type="submit" id="btn-yt-start" class="btn-primary">⬇ Download ke Folder Samba</button>
              <span style="font-size:12px;color:var(--text-secondary)">Otomatis ekstrak cover art & metadata via ffmpeg lalu masuk library</span>
            </div>
          </form>
        </div>

        <div class="section-heading">
          <h2>Antrean & Riwayat Download</h2>
        </div>
        <div id="dl-jobs-list" class="dl-jobs-list"></div>
      </div>
    `;

    renderDownloadJobsList();

    const urlInput = $("#yt-url-input", container);
    const filenameInput = $("#yt-filename-input", container);
    const previewBtn = $("#btn-yt-preview", container);
    const previewBox = $("#yt-preview-box", container);

    $("#btn-yt-clean-name", container).addEventListener("click", () => {
      if (!filenameInput.value.trim()) return;
      filenameInput.value = cleanMusicTitle(filenameInput.value);
    });

    previewBtn.addEventListener("click", async () => {
      const url = urlInput.value.trim();
      if (!url) {
        toast("Paste link YouTube terlebih dahulu", "info");
        return;
      }
      previewBtn.disabled = true;
      previewBtn.textContent = "Memeriksa...";
      try {
        const info = await api("/api/yt/info", {
          method: "POST",
          body: JSON.stringify({ url }),
        });
        state.downloadPreview = info;
        previewBox.classList.remove("hidden");
        previewBox.innerHTML = `
          <div class="dl-preview">
            ${info.thumbnail ? `<img class="dl-preview-thumb" src="${escapeHtml(info.thumbnail)}" alt="" />` : ""}
            <div class="dl-preview-meta">
              <div class="dl-preview-title">${escapeHtml(info.title)}</div>
              <div class="dl-preview-sub">
                ${escapeHtml(info.channel)}
                ${info.isPlaylist ? ` • Playlist (${info.entryCount} item)` : info.duration ? ` • ${formatDuration(info.duration)}` : ""}
              </div>
            </div>
          </div>
        `;
        if (!info.isPlaylist) {
          filenameInput.value = cleanMusicTitle(info.title) || info.title;
        } else {
          filenameInput.value = "";
          $("#yt-playlist-check", container).checked = true;
        }
      } catch (err) {
        toast(`Gagal cek info: ${err.message}`, "error");
      } finally {
        previewBtn.disabled = false;
        previewBtn.textContent = "Cek Info";
      }
    });

    $("#yt-download-form", container).addEventListener("submit", async (e) => {
      e.preventDefault();
      const url = urlInput.value.trim();
      if (!url) return;
      const startBtn = $("#btn-yt-start", container);
      startBtn.disabled = true;
      try {
        const job = await api("/api/yt/download", {
          method: "POST",
          body: JSON.stringify({
            url,
            folder: $("#yt-folder-input", container).value.trim(),
            format: $("#yt-format-select", container).value,
            quality: $("#yt-quality-select", container).value,
            allowPlaylist: $("#yt-playlist-check", container).checked,
            customFilename: filenameInput.value.trim() || undefined,
            title: state.downloadPreview?.webpageUrl === url ? state.downloadPreview.title : undefined,
            artist: state.downloadPreview?.webpageUrl === url ? state.downloadPreview.channel : undefined,
            thumbnail: state.downloadPreview?.webpageUrl === url ? state.downloadPreview.thumbnail : undefined,
          }),
        });
        upsertDownloadJob(job);
        updateDownloadBadge();
        renderDownloadJobsList();
        toast("Download dimasukkan ke antrean!", "success");
        urlInput.value = "";
        filenameInput.value = "";
        previewBox.classList.add("hidden");
        previewBox.innerHTML = "";
        state.downloadPreview = null;
      } catch (err) {
        toast(err.message, "error");
      } finally {
        startBtn.disabled = false;
      }
    });
  }

  // ==================== QUEUE DRAWER ====================
  function renderQueueDrawer() {
    const p = getActivePlayer();
    const el = $("#queue-content");
    if (!p.queue || p.queue.length === 0) {
      el.innerHTML = `<div class="empty-state" style="padding:30px 10px"><p>Antrean kosong</p></div>`;
      return;
    }

    const cur = p.currentTrack;
    const upcoming = p.queue
      .map((t, idx) => ({ t, idx }))
      .filter(({ idx }) => idx !== p.currentIndex);

    el.innerHTML = `
      <div style="font-size:12px;color:var(--text-secondary);padding:0 4px 10px;display:flex;flex-direction:column;gap:6px">
        <div>
          Output: <strong style="color:${state.outputMode === "alsa" ? "var(--accent)" : "#fff"}">${state.outputMode === "alsa" ? "DietPi Speaker (ALSA)" : "Web Browser"}</strong>
          ${p.autoNonstop ? ` • <strong style="color:var(--accent)">∞ 24/7 Nonstop</strong>` : ""}
        </div>
        ${p.currentPlaylistName ? `<div>Playlist aktif: <strong style="color:#fff">${escapeHtml(p.currentPlaylistName)}</strong></div>` : ""}
        <button id="btn-queue-random-pl" class="btn-secondary" style="padding:6px 12px;font-size:12px;align-self:flex-start">🎲 Ganti ke Random Playlist</button>
      </div>
      ${
        cur
          ? `<div class="queue-section-label">Now Playing</div>
             <div class="queue-item active">
               <div class="track-thumb">${coverImgHtml(cur.cover_key)}</div>
               <div class="track-title-wrap">
                 <div class="track-title-text" style="max-width:220px">${escapeHtml(cur.title)}</div>
                 <div class="track-artist-text" style="max-width:220px">${escapeHtml(cur.artist)}</div>
               </div>
             </div>`
          : ""
      }
      <div class="queue-section-label">Next in Queue (${upcoming.length})</div>
      ${upcoming
        .map(
          ({ t, idx }) => `
        <div class="queue-item" data-queue-idx="${idx}">
          <div class="track-thumb">${coverImgHtml(t.cover_key)}</div>
          <div class="track-title-wrap">
            <div class="track-title-text" style="max-width:220px">${escapeHtml(t.title)}</div>
            <div class="track-artist-text" style="max-width:220px">${escapeHtml(t.artist)}</div>
          </div>
        </div>`
        )
        .join("")}
    `;

    $("#btn-queue-random-pl", el)?.addEventListener("click", () => playRandomPlaylist());

    $$("[data-queue-idx]", el).forEach((row) => {
      row.addEventListener("click", () => {
        const idx = Number(row.dataset.queueIdx);
        playTracks(p.queue, idx);
      });
    });
  }

  // ==================== ACTIONS & MODALS ====================
  async function toggleLike(trackId) {
    try {
      const updated = await api(`/api/tracks/${trackId}/like`, { method: "POST" });
      syncUpdatedTrack(updated);
      if (state.view === "liked") renderCurrentView();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  function openTrackContextMenu(evt, track, opts = {}) {
    const menu = $("#context-menu");
    const playlistItems =
      state.playlists.length > 0
        ? state.playlists
            .map(
              (pl) => `<button class="ctx-item" data-ctx="add-pl" data-pl-id="${pl.id}">+ ${escapeHtml(pl.name)}</button>`
            )
            .join("")
        : `<div style="padding:6px 12px;font-size:12px;color:var(--text-muted)">Belum ada playlist</div>`;

    menu.innerHTML = `
      <button class="ctx-item" data-ctx="play-now">▶ Putar Sekarang</button>
      <button class="ctx-item" data-ctx="queue">＋ Tambah ke Antrean</button>
      <button class="ctx-item" data-ctx="like">${track.is_liked ? "💔 Hapus dari Liked" : "💚 Tambah ke Liked"}</button>
      <button class="ctx-item" data-ctx="rename">✏️ Rename / Edit Info</button>
      ${opts.playlistId ? `<button class="ctx-item" data-ctx="remove-pl">✕ Hapus dari Playlist Ini</button>` : ""}
      <div class="ctx-divider"></div>
      <div class="ctx-sublabel">Tambah ke Playlist</div>
      ${playlistItems}
      <div class="ctx-divider"></div>
      <a class="ctx-item" href="/api/download/${track.id}" download style="text-decoration:none;color:inherit">⬇ Download File</a>
      <button class="ctx-item danger" data-ctx="delete">🗑 Hapus File dari Samba</button>
    `;

    menu.classList.remove("hidden");
    const mw = menu.offsetWidth || 220;
    const mh = menu.offsetHeight || 280;
    const x = Math.min(evt.clientX, window.innerWidth - mw - 12);
    const y = Math.min(evt.clientY, window.innerHeight - mh - 12);
    menu.style.left = `${Math.max(8, x)}px`;
    menu.style.top = `${Math.max(8, y)}px`;

    menu.onclick = async (e) => {
      const btn = e.target.closest("[data-ctx]");
      if (!btn) return;
      const action = btn.dataset.ctx;
      closeContextMenu();

      if (action === "play-now") {
        const idx = state.currentViewTracks.findIndex((t) => t.id === track.id);
        await playTracks(state.currentViewTracks.length ? state.currentViewTracks : [track], Math.max(0, idx));
      } else if (action === "queue") {
        await addToQueue(track);
      } else if (action === "like") {
        await toggleLike(track.id);
      } else if (action === "rename") {
        openRenameTrackModal(track);
      } else if (action === "add-pl") {
        const plId = Number(btn.dataset.plId);
        await api(`/api/playlists/${plId}/tracks`, {
          method: "POST",
          body: JSON.stringify({ trackId: track.id }),
        });
        toast("Ditambahkan ke playlist", "success");
        refreshPlaylists();
      } else if (action === "remove-pl" && opts.playlistId) {
        await api(`/api/playlists/${opts.playlistId}/tracks/${track.id}`, { method: "DELETE" });
        toast("Dihapus dari playlist", "success");
        refreshPlaylists();
        renderCurrentView();
      } else if (action === "delete") {
        if (!confirm(`Hapus permanen file "${track.filename}" dari folder Samba?\n\nFile di disk akan ikut terhapus!`)) {
          return;
        }
        try {
          await api(`/api/tracks/${track.id}`, { method: "DELETE" });
          toast(`File dihapus: ${track.filename}`, "success");
          refreshHealth();
          renderCurrentView();
        } catch (err) {
          toast(`Gagal menghapus: ${err.message}`, "error");
        }
      }
    };
  }

  function closeContextMenu() {
    $("#context-menu").classList.add("hidden");
  }

  function openModal(html, wide = false) {
    const box = $("#modal-box");
    box.classList.toggle("modal-wide", wide);
    box.innerHTML = html;
    $("#modal-overlay").classList.remove("hidden");
  }

  function closeModal() {
    $("#modal-overlay").classList.add("hidden");
  }

  async function openAddTracksToPlaylistModal(playlist) {
    const existingIds = new Set((playlist.tracks || []).map((t) => t.id));
    const selectedIds = new Set();
    const folderData = await api("/api/folders").catch(() => ({ allFolders: [""] }));
    const folders = folderData.allFolders || [""];

    openModal(
      `
      <div class="modal-title">Tambah Lagu ke "${escapeHtml(playlist.name)}"</div>
      <div class="picker-toolbar">
        <input id="picker-search" class="text-input" type="search" placeholder="Cari judul, artis, album..." autocomplete="off" />
        <select id="picker-folder" class="select-input">
          <option value="__ALL__">Semua Folder</option>
          ${folders.map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f || "/ (Root)")}</option>`).join("")}
        </select>
      </div>
      <div id="picker-list" class="picker-list"><div class="loading-state" style="padding:30px">Memuat daftar lagu...</div></div>
      <div class="picker-footer">
        <button type="button" id="picker-select-all" class="btn-secondary">Pilih Semua yang Tampil</button>
        <div style="display:flex;gap:8px;margin-left:auto">
          <button type="button" id="modal-cancel" class="btn-secondary">Batal</button>
          <button type="button" id="picker-save" class="btn-primary" disabled>Tambahkan (0)</button>
        </div>
      </div>
    `,
      true
    );

    const listEl = $("#picker-list");
    const searchEl = $("#picker-search");
    const folderEl = $("#picker-folder");
    const saveBtn = $("#picker-save");
    let visibleTracks = [];

    $("#modal-cancel").onclick = closeModal;
    searchEl.focus();

    const updateSaveBtn = () => {
      saveBtn.disabled = selectedIds.size === 0;
      saveBtn.textContent = `Tambahkan (${selectedIds.size})`;
    };

    const loadList = async () => {
      const q = searchEl.value.trim();
      const folder = folderEl.value;
      const params = new URLSearchParams({ limit: "250" });
      if (q) params.set("search", q);
      if (folder !== "__ALL__") {
        params.set("folder", folder);
        params.set("recursive", "true");
      }
      const res = await api(`/api/tracks?${params.toString()}`);
      visibleTracks = res.tracks || [];

      if (visibleTracks.length === 0) {
        listEl.innerHTML = `<div class="empty-state" style="padding:28px"><p>Tidak ada lagu yang cocok</p></div>`;
        return;
      }

      listEl.innerHTML = visibleTracks
        .map((t) => {
          const already = existingIds.has(t.id);
          const checked = already || selectedIds.has(t.id);
          return `
            <label class="picker-row ${already ? "already" : ""}" data-tid="${t.id}">
              <input type="checkbox" ${checked ? "checked" : ""} ${already ? "disabled" : ""} data-pick-id="${t.id}" />
              <div class="track-thumb" style="width:34px;height:34px">${coverImgHtml(t.cover_key)}</div>
              <div class="picker-row-meta">
                <div class="picker-row-title">${escapeHtml(t.title)}</div>
                <div class="picker-row-sub">${escapeHtml(t.artist)} • ${escapeHtml(t.folder || "/")}</div>
              </div>
              <span style="font-size:12px;color:${already ? "var(--accent)" : "var(--text-muted)"}">
                ${already ? "✓ Sudah ada" : formatDuration(t.duration)}
              </span>
            </label>
          `;
        })
        .join("");

      $$("[data-pick-id]", listEl).forEach((cb) => {
        cb.addEventListener("change", () => {
          const id = Number(cb.dataset.pickId);
          if (cb.checked) selectedIds.add(id);
          else selectedIds.delete(id);
          updateSaveBtn();
        });
      });
    };

    let timer = null;
    searchEl.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(loadList, 180);
    });
    folderEl.addEventListener("change", loadList);

    $("#picker-select-all").addEventListener("click", () => {
      for (const t of visibleTracks) {
        if (!existingIds.has(t.id)) selectedIds.add(t.id);
      }
      $$("[data-pick-id]:not(:disabled)", listEl).forEach((cb) => {
        cb.checked = true;
      });
      updateSaveBtn();
    });

    saveBtn.addEventListener("click", async () => {
      if (selectedIds.size === 0) return;
      saveBtn.disabled = true;
      saveBtn.textContent = "Menyimpan...";
      try {
        await api(`/api/playlists/${playlist.id}/tracks`, {
          method: "POST",
          body: JSON.stringify({ trackIds: Array.from(selectedIds) }),
        });
        toast(`${selectedIds.size} lagu ditambahkan ke "${playlist.name}"`, "success");
        closeModal();
        await refreshPlaylists();
        renderCurrentView();
      } catch (err) {
        toast(err.message, "error");
        updateSaveBtn();
      }
    });

    await loadList();
  }

  async function openSaveFolderToPlaylistModal(folderPath) {
    const res = await api(`/api/tracks?folder=${encodeURIComponent(folderPath)}&recursive=true&sort=folder&limit=2000`);
    if (!res.tracks?.length) {
      toast("Folder ini tidak memiliki lagu", "info");
      return;
    }
    const defaultName = folderPath ? folderPath.split("/").pop() : "All Music";
    openModal(`
      <div class="modal-title">Simpan Folder ke Custom Playlist</div>
      <p style="font-size:13px;color:var(--text-secondary);margin-bottom:14px">
        ${res.tracks.length} lagu dari <code>${escapeHtml(folderPath || "music/")}</code> akan dimasukkan ke playlist.
      </p>
      <form id="folder-to-pl-form">
        <div class="form-field">
          <label for="fpl-target">Pilih Playlist Tujuan</label>
          <select id="fpl-target" class="select-input">
            <option value="__NEW__">+ Buat Playlist Baru</option>
            ${state.playlists.map((p) => `<option value="${p.id}">${escapeHtml(p.name)} (${p.track_count || 0} lagu)</option>`).join("")}
          </select>
        </div>
        <div id="fpl-new-name-wrap" class="form-field">
          <label for="fpl-new-name">Nama Playlist Baru</label>
          <input id="fpl-new-name" class="text-input" value="${escapeHtml(defaultName)}" required />
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">Simpan ${res.tracks.length} Lagu</button>
        </div>
      </form>
    `);

    const targetSel = $("#fpl-target");
    const newWrap = $("#fpl-new-name-wrap");
    const newNameInput = $("#fpl-new-name");
    $("#modal-cancel").onclick = closeModal;

    targetSel.onchange = () => {
      const isNew = targetSel.value === "__NEW__";
      newWrap.classList.toggle("hidden", !isNew);
      newNameInput.required = isNew;
    };

    $("#folder-to-pl-form").onsubmit = async (e) => {
      e.preventDefault();
      try {
        let plId = targetSel.value;
        if (plId === "__NEW__") {
          const created = await api("/api/playlists", {
            method: "POST",
            body: JSON.stringify({ name: newNameInput.value.trim(), description: `Dari folder ${folderPath || "/"}` }),
          });
          plId = String(created.id);
        }
        await api(`/api/playlists/${plId}/tracks`, {
          method: "POST",
          body: JSON.stringify({ trackIds: res.tracks.map((t) => t.id) }),
        });
        toast(`${res.tracks.length} lagu berhasil disimpan ke playlist!`, "success");
        closeModal();
        await refreshPlaylists();
        navigate("playlist", plId);
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  function openRenameTrackModal(track) {
    const dotIdx = track.filename.lastIndexOf(".");
    const ext = dotIdx > 0 ? track.filename.slice(dotIdx) : "";
    const baseName = dotIdx > 0 ? track.filename.slice(0, dotIdx) : track.filename;

    openModal(`
      <div class="modal-title" style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <span>Rename / Edit Lagu</span>
        <button type="button" id="btn-clean-track-meta" class="btn-secondary" style="padding:5px 11px;font-size:12px" title="Hapus embel-embel seperti (Official Video), (Lyrics), dll.">✨ Bersihkan</button>
      </div>
      <form id="rename-track-form">
        <div class="form-field">
          <label for="rn-title">Judul Lagu</label>
          <input id="rn-title" class="text-input" required value="${escapeHtml(track.title)}" />
        </div>
        <div class="form-field">
          <label for="rn-artist">Artis</label>
          <input id="rn-artist" class="text-input" value="${escapeHtml(track.artist)}" />
        </div>
        <div class="form-field">
          <label for="rn-album">Album</label>
          <input id="rn-album" class="text-input" value="${escapeHtml(track.album)}" />
        </div>
        <div class="form-field">
          <label for="rn-filename">Nama File di Folder Samba <span style="color:var(--text-muted)">(${escapeHtml(ext || "tanpa ekstensi")})</span></label>
          <div class="dl-url-row">
            <input id="rn-filename" class="text-input" value="${escapeHtml(baseName)}" />
            <button type="button" id="btn-sync-filename" class="btn-secondary" style="white-space:nowrap;font-size:12px;padding:8px 11px" title="Isi otomatis dari Artis - Judul">Dari Judul</button>
          </div>
        </div>
        <label class="dl-checkbox-row">
          <input id="rn-rename-file" type="checkbox" checked />
          <span>Ikut rename file asli di disk (<code>${escapeHtml(track.folder || "music/")}</code>)</span>
        </label>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">Simpan Perubahan</button>
        </div>
      </form>
    `);

    const titleEl = $("#rn-title");
    const artistEl = $("#rn-artist");
    const albumEl = $("#rn-album");
    const fileEl = $("#rn-filename");
    const renameCheck = $("#rn-rename-file");

    $("#modal-cancel").onclick = closeModal;
    titleEl.focus();
    titleEl.select();

    $("#btn-clean-track-meta").onclick = () => {
      titleEl.value = cleanMusicTitle(titleEl.value) || titleEl.value;
      fileEl.value = cleanMusicTitle(fileEl.value) || fileEl.value;
    };

    $("#btn-sync-filename").onclick = () => {
      const a = artistEl.value.trim();
      const t = titleEl.value.trim();
      fileEl.value = a && a !== "Unknown Artist" ? `${a} - ${t}` : t;
    };

    renameCheck.onchange = () => {
      fileEl.disabled = !renameCheck.checked;
    };

    $("#rename-track-form").onsubmit = async (e) => {
      e.preventDefault();
      try {
        const updated = await api(`/api/tracks/${track.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            title: titleEl.value.trim(),
            artist: artistEl.value.trim(),
            album: albumEl.value.trim(),
            filename: fileEl.value.trim(),
            renameFile: renameCheck.checked,
          }),
        });
        syncUpdatedTrack(updated);
        toast(`Berhasil diperbarui: ${updated.title}`, "success");
        closeModal();
        renderCurrentView();
      } catch (err) {
        toast(`Gagal rename: ${err.message}`, "error");
      }
    };
  }

  function openPlaylistModal(existing = null) {
    openModal(`
      <div class="modal-title">${existing ? "Edit Playlist" : "Buat Playlist Baru"}</div>
      <form id="playlist-form">
        <div class="form-field">
          <label for="pl-name">Nama Playlist</label>
          <input id="pl-name" class="text-input" required placeholder="Misal: Santai Malam, Kerja Fokus..." value="${escapeHtml(existing?.name || "")}" />
        </div>
        <div class="form-field">
          <label for="pl-desc">Deskripsi (opsional)</label>
          <textarea id="pl-desc" class="text-input" rows="3" placeholder="Keterangan singkat...">${escapeHtml(existing?.description || "")}</textarea>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">${existing ? "Simpan" : "Buat Playlist"}</button>
        </div>
      </form>
    `);

    $("#modal-cancel").onclick = closeModal;
    $("#pl-name").focus();
    $("#playlist-form").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#pl-name").value.trim();
      const description = $("#pl-desc").value.trim();
      if (!name) return;
      try {
        if (existing) {
          await api(`/api/playlists/${existing.id}`, {
            method: "PATCH",
            body: JSON.stringify({ name, description }),
          });
          toast("Playlist diperbarui", "success");
          closeModal();
          await refreshPlaylists();
          if (state.view === "playlist") renderCurrentView();
        } else {
          const created = await api("/api/playlists", {
            method: "POST",
            body: JSON.stringify({ name, description }),
          });
          toast(`Playlist "${created.name}" dibuat`, "success");
          closeModal();
          await refreshPlaylists();
          navigate("playlist", String(created.id));
        }
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  function openCreateFolderModal(parentPath) {
    openModal(`
      <div class="modal-title">Buat Folder Baru di Samba</div>
      <form id="folder-form">
        <div class="form-field">
          <label for="folder-name">Nama Folder (di dalam <code>music/${escapeHtml(parentPath)}</code>)</label>
          <input id="folder-name" class="text-input" required placeholder="Misal: Jazz atau 90s/Indo" />
        </div>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" id="modal-cancel">Batal</button>
          <button type="submit" class="btn-primary">Buat Folder</button>
        </div>
      </form>
    `);
    $("#modal-cancel").onclick = closeModal;
    $("#folder-name").focus();
    $("#folder-form").onsubmit = async (e) => {
      e.preventDefault();
      const name = $("#folder-name").value.trim();
      if (!name) return;
      const fullRel = parentPath ? `${parentPath}/${name}` : name;
      try {
        await api("/api/folders", { method: "POST", body: JSON.stringify({ path: fullRel }) });
        toast(`Folder dibuat: ${fullRel}`, "success");
        closeModal();
        renderCurrentView();
      } catch (err) {
        toast(err.message, "error");
      }
    };
  }

  // ==================== DATA REFRESHERS ====================
  async function refreshHealth() {
    try {
      const h = await api("/api/health");
      state.health = h;
      $("#sidebar-samba-path").textContent = h.musicDir;
      $("#sidebar-samba-path").title = h.musicDir;
      $("#sidebar-liked-count").textContent = String(h.stats?.liked_count ?? 0);
      $("#topbar-db-badge").textContent = h.dbDialect === "postgres" ? "PostgreSQL" : "SQLite";
    } catch {}
  }

  async function refreshPlaylists() {
    try {
      state.playlists = await api("/api/playlists");
      const plBadge = $("#sidebar-pl-count");
      if (plBadge) plBadge.textContent = String(state.playlists.length);
      const listEl = $("#sidebar-playlists");
      if (state.playlists.length === 0) {
        listEl.innerHTML = `<div style="padding:8px 12px;font-size:12px;color:var(--text-muted)">Belum ada playlist</div>`;
        return;
      }
      listEl.innerHTML = state.playlists
        .map(
          (pl) => `
          <button class="playlist-nav-item ${state.view === "playlist" && String(state.viewParam) === String(pl.id) ? "active" : ""}" data-playlist-id="${pl.id}">
            <span class="playlist-nav-name">${escapeHtml(pl.name)}</span>
            <span class="playlist-nav-count">${pl.track_count || 0}</span>
          </button>`
        )
        .join("");

      $$(".playlist-nav-item", listEl).forEach((btn) => {
        btn.addEventListener("click", () => navigate("playlist", btn.dataset.playlistId));
      });
    } catch {}
  }

  async function refreshAlsaDevices() {
    try {
      const res = await api("/api/alsa/devices");
      state.alsaDevices = res.devices || [];
      const sel = $("#alsa-device-select");
      sel.innerHTML = state.alsaDevices
        .map(
          (d) => `<option value="${escapeHtml(d.id)}" ${d.id === res.current ? "selected" : ""}>${escapeHtml(d.label)}</option>`
        )
        .join("");
    } catch {}
  }

  function closeMobileSidebar() {
    $("#sidebar").classList.remove("open");
    $("#sidebar-backdrop").classList.add("hidden");
  }

  // ==================== EVENT LISTENERS ====================
  function bindGlobalEvents() {
    document.addEventListener("click", (e) => {
      const navEl = e.target.closest("[data-nav]");
      if (navEl && navEl.dataset.nav) {
        navigate(navEl.dataset.nav);
      }
    });

    $("#btn-mobile-menu").addEventListener("click", () => {
      $("#sidebar").classList.toggle("open");
      $("#sidebar-backdrop").classList.toggle("hidden");
    });
    $("#sidebar-backdrop").addEventListener("click", closeMobileSidebar);

    $("#btn-new-playlist").addEventListener("click", () => openPlaylistModal());
    $("#btn-sidebar-create-pl")?.addEventListener("click", () => openPlaylistModal());

    // Rescan library
    $("#btn-rescan").addEventListener("click", async () => {
      const lbl = $("#btn-rescan-label");
      lbl.textContent = "Scanning...";
      try {
        const res = await api("/api/scan", { method: "POST" });
        toast(`Scan selesai: ${res.scanned} file (${res.addedOrUpdated} baru/update)`, "success");
        await refreshHealth();
        await renderCurrentView();
      } catch (err) {
        toast(`Scan gagal: ${err.message}`, "error");
      } finally {
        lbl.textContent = "Rescan Library";
      }
    });

    // Quick search
    let searchTimer = null;
    $("#quick-search-input").addEventListener("input", (e) => {
      state.searchQuery = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (state.view !== "search") navigate("search");
        else renderCurrentView();
      }, 220);
    });

    // Player controls
    $("#btn-play-pause").addEventListener("click", playerTogglePlay);
    $("#btn-next").addEventListener("click", playerNext);
    $("#btn-prev").addEventListener("click", playerPrev);
    $("#btn-shuffle").addEventListener("click", playerToggleShuffle);
    $("#btn-repeat").addEventListener("click", playerCycleRepeat);
    $("#btn-nonstop").addEventListener("click", playerToggleNonstop);
    $("#btn-mute").addEventListener("click", playerToggleMute);

    $("#btn-player-like").addEventListener("click", () => {
      const cur = getActivePlayer().currentTrack;
      if (cur) toggleLike(cur.id);
    });

    // Seek bar
    const seek = $("#seek-slider");
    seek.addEventListener("input", () => {
      state.isSeeking = true;
      $("#time-current").textContent = formatDuration(Number(seek.value));
    });
    seek.addEventListener("change", () => {
      state.isSeeking = false;
      playerSeek(Number(seek.value));
    });

    // Volume slider
    $("#volume-slider").addEventListener("input", (e) => {
      playerSetVolume(Number(e.target.value));
    });

    // Output Switcher popover
    const togglePopover = (e) => {
      e.stopPropagation();
      const pop = $("#output-popover");
      const opening = pop.classList.contains("hidden");
      pop.classList.toggle("hidden");
      if (opening) refreshAlsaDevices();
    };
    $("#btn-output-switcher").addEventListener("click", togglePopover);
    $("#topbar-output-pill").addEventListener("click", togglePopover);

    $("#opt-output-web").addEventListener("click", async () => {
      $("#output-popover").classList.add("hidden");
      await switchOutputMode("web", true);
    });

    $("#opt-output-alsa").addEventListener("click", async () => {
      $("#output-popover").classList.add("hidden");
      await switchOutputMode("alsa", true);
    });

    $("#alsa-device-select").addEventListener("change", async (e) => {
      try {
        state.alsa = await api("/api/alsa/device", {
          method: "POST",
          body: JSON.stringify({ device: e.target.value }),
        });
        toast(`ALSA device diubah ke ${state.alsa.device}`, "success");
        renderPlayerBar();
      } catch (err) {
        toast(err.message, "error");
      }
    });

    // Queue Drawer
    $("#btn-queue").addEventListener("click", () => {
      const drawer = $("#queue-drawer");
      drawer.classList.toggle("hidden");
      if (!drawer.classList.contains("hidden")) renderQueueDrawer();
    });
    $("#btn-close-queue").addEventListener("click", () => $("#queue-drawer").classList.add("hidden"));

    // Dismiss popups on outside click
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#context-menu")) closeContextMenu();
      if (!e.target.closest(".output-switcher-wrap") && !e.target.closest("#topbar-output-pill")) {
        $("#output-popover").classList.add("hidden");
      }
    });

    $("#modal-overlay").addEventListener("click", (e) => {
      if (e.target === $("#modal-overlay")) closeModal();
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) {
        if (e.key === "Escape") document.activeElement.blur();
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        playerTogglePlay();
      } else if (e.key === "/") {
        e.preventDefault();
        $("#quick-search-input").focus();
      } else if (e.key === "n" || e.key === "N") {
        playerNext();
      } else if (e.key === "p" || e.key === "P") {
        playerPrev();
      } else if (e.key === "m" || e.key === "M") {
        playerToggleMute();
      } else if (e.key === "ArrowRight") {
        playerSeek((getActivePlayer().position || 0) + 5);
      } else if (e.key === "ArrowLeft") {
        playerSeek(Math.max(0, (getActivePlayer().position || 0) - 5));
      } else if (e.key === "Escape") {
        closeModal();
        closeContextMenu();
        $("#output-popover").classList.add("hidden");
      }
    });
  }

  // ==================== BOOTSTRAP ====================
  async function init() {
    bindGlobalEvents();
    connectWs();
    await Promise.all([
      refreshHealth(),
      refreshPlaylists(),
      api("/api/alsa/state")
        .then((s) => {
          state.alsa = s;
          if (state.outputMode === "alsa" && !s.available) {
            state.outputMode = "web";
          }
        })
        .catch(() => {}),
      refreshAlsaDevices(),
    ]);
    renderPlayerBar();
    await navigate("home");
  }

  init();
})();
