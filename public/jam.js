/* Jam room client: SoundCloud widget + Socket.IO sync */

const code = location.pathname.split("/").pop().toUpperCase();
const hostKey =
  localStorage.getItem("jam:hostKey:" + code) ||
  sessionStorage.getItem("jam:hostKey:" + code) ||
  null;

const $ = (id) => document.getElementById(id);
$("roomCode").textContent = code;

const socket = io();

let myId = null;
let state = null;        // latest server state
let widget = null;       // SC.Widget instance
let loadedTrackUrl = null;
let clockOffset = 0;     // serverTime - localTime
let suppressEvents = false; // ignore widget events we caused ourselves

const amHost = () => state && state.hostId === myId;
const extMode = () => state && state.extMode; // host's extension is driving
// who may drive playback from this page?
const canDrive = () =>
  state && (state.linked ? !(amHost() && extMode()) : amHost() && !extMode());

/* ---------- toast ---------- */
let toastTimer;
function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
}

/* ---------- clock sync ---------- */
function syncClock() {
  const t0 = Date.now();
  socket.emit("ping:time", null, (serverNow) => {
    const rtt = Date.now() - t0;
    clockOffset = serverNow + rtt / 2 - Date.now();
  });
}

/* ---------- expected position math ---------- */
function expectedPosition(s) {
  if (!s.isPlaying) return s.positionMs;
  const serverNow = Date.now() + clockOffset;
  return s.positionMs + (serverNow - s.serverTime);
}

/* ---------- widget management ---------- */
function ensureWidget(trackUrl, autoPlay) {
  if (loadedTrackUrl === trackUrl) return Promise.resolve();
  loadedTrackUrl = trackUrl;

  return new Promise((resolve) => {
    const box = $("playerBox");
    $("playerEmpty").hidden = true;

    let iframe = document.getElementById("scWidget");
    const src =
      "https://w.soundcloud.com/player/?url=" +
      encodeURIComponent(trackUrl) +
      "&auto_play=false&show_comments=false&visual=false";

    if (!iframe) {
      iframe = document.createElement("iframe");
      iframe.id = "scWidget";
      iframe.allow = "autoplay";
      iframe.src = src;
      box.appendChild(iframe);
      widget = SC.Widget(iframe);
      bindWidgetEvents();
      widget.bind(SC.Widget.Events.READY, () => resolve());
    } else {
      suppressEvents = true;
      widget.load(trackUrl, {
        auto_play: !!autoPlay,
        show_comments: false,
        visual: false,
        callback: () => {
          suppressEvents = false;
          resolve();
        },
      });
    }
  });
}

function bindWidgetEvents() {
  // Host's widget actions drive the room (only when extension isn't driving)
  widget.bind(SC.Widget.Events.PLAY, () => {
    if (suppressEvents || !canDrive()) return;
    widget.getPosition((pos) => socket.emit("jam:play", { positionMs: pos }));
  });

  widget.bind(SC.Widget.Events.PAUSE, () => {
    if (suppressEvents || !canDrive()) return;
    widget.getPosition((pos) => socket.emit("jam:pause", { positionMs: pos }));
  });

  widget.bind(SC.Widget.Events.SEEK, () => {
    if (suppressEvents || !canDrive()) return;
    widget.getPosition((pos) =>
      socket.emit("jam:position", { positionMs: pos, isPlaying: state?.isPlaying ?? true })
    );
  });

  widget.bind(SC.Widget.Events.FINISH, () => {
    if (amHost() && !extMode()) socket.emit("jam:next");
  });
}

/* apply server state to the local widget */
async function applyPlayback(s) {
  const track = s.queue[s.currentIndex];
  if (!track) return;

  // host in extension mode listens on soundcloud.com, not here -
  // keep the room widget paused for them to avoid double audio
  if (amHost() && s.extMode) {
    await ensureWidget(track.url, false);
    suppressEvents = true;
    widget.pause();
    setTimeout(() => (suppressEvents = false), 500);
    return;
  }

  await ensureWidget(track.url, s.isPlaying);

  suppressEvents = true;
  const target = expectedPosition(s);
  widget.seekTo(Math.max(0, target));
  if (s.isPlaying) widget.play();
  else widget.pause();
  setTimeout(() => (suppressEvents = false), 800);
}

/* drift correction for guests, host heartbeat */
setInterval(() => {
  if (!state || !widget || state.currentIndex === -1) return;

  if (amHost() && !state.linked) {
    if (extMode()) return; // extension is the source of truth
    widget.getPosition((pos) => {
      widget.isPaused((paused) => {
        socket.emit("jam:position", { positionMs: pos, isPlaying: !paused });
      });
    });
  } else if (state.isPlaying) {
    widget.getPosition((pos) => {
      const target = expectedPosition(state);
      if (Math.abs(pos - target) > 1200) {
        suppressEvents = true;
        widget.seekTo(target);
        widget.play();
        setTimeout(() => (suppressEvents = false), 800);
      }
    });
  } else {
    // room says paused -> make sure we're actually paused (self-healing)
    widget.isPaused((paused) => {
      if (!paused) {
        suppressEvents = true;
        widget.pause();
        setTimeout(() => (suppressEvents = false), 800);
      }
    });
  }
}, 5000);

/* ---------- rendering ---------- */
function render() {
  if (!state) return;

  const host = amHost();

  // role note
  if (state.linked) {
    $("roleNote").textContent =
      "Linked jam — anyone's play/pause controls everyone. " +
      (state.extMode ? "Live from a SoundCloud tab." : "");
  } else if (host && state.extMode) {
    $("roleNote").textContent =
      "Live from your SoundCloud — listen on soundcloud.com, friends follow along.";
  } else if (host) {
    $("roleNote").textContent =
      "You're the host — your play/pause controls everyone.";
  } else if (state.extMode) {
    $("roleNote").textContent = "Following the host's SoundCloud, live.";
  } else {
    $("roleNote").textContent = "The host controls playback. You can add tracks!";
  }

  $("nextBtn").hidden = !host || state.extMode || state.queue.length === 0;
  $("shield").hidden = (host && !state.extMode) || state.linked;

  // host key panel (only for the creator, who has it in sessionStorage)
  const keyPanel = $("hostKeyPanel");
  if (keyPanel) keyPanel.hidden = !(host && hostKey);

  // queue
  const list = $("queueList");
  list.innerHTML = "";
  state.queue.forEach((t, i) => {
    const li = document.createElement("li");
    if (i === state.currentIndex) li.classList.add("current");

    const img = document.createElement("img");
    img.src = t.artwork || "";
    img.alt = "";

    const meta = document.createElement("div");
    meta.className = "meta";
    const title = document.createElement("div");
    title.className = "title";
    title.textContent = t.title;
    const author = document.createElement("div");
    author.className = "author";
    author.textContent = t.author;
    meta.append(title, author);

    li.append(img, meta);

    if (i === state.currentIndex) {
      const tag = document.createElement("span");
      tag.className = "now-tag";
      tag.textContent = state.isPlaying ? "Playing" : "Paused";
      li.appendChild(tag);
    } else if (host && !state.extMode) {
      const playBtn = document.createElement("button");
      playBtn.className = "icon-btn";
      playBtn.title = "Play this track";
      playBtn.textContent = "▶";
      playBtn.onclick = () => socket.emit("jam:playIndex", { index: i });

      const rmBtn = document.createElement("button");
      rmBtn.className = "icon-btn";
      rmBtn.title = "Remove";
      rmBtn.textContent = "✕";
      rmBtn.onclick = () => socket.emit("jam:queue:remove", { id: t.id });

      li.append(playBtn, rmBtn);
    }

    list.appendChild(li);
  });

  // participants
  const people = $("peopleList");
  people.innerHTML = "";
  state.participants.forEach((p) => {
    const li = document.createElement("li");
    li.textContent = p.isHost ? p.name + " (host)" : p.name;
    if (p.isHost) li.classList.add("host");
    people.appendChild(li);
  });
}

/* ---------- socket events ---------- */
socket.on("jam:state", async (s) => {
  state = s;
  render();
  if (s.currentIndex !== -1) await applyPlayback(s);
});

socket.on("jam:tick", (tick) => {
  if (!state) return;
  const wasPlaying = state.isPlaying;
  state.positionMs = tick.positionMs;
  state.isPlaying = tick.isPlaying;
  state.serverTime = tick.serverTime;

  // apply play/pause flips that arrive via tick (not just full state)
  if (widget && wasPlaying !== state.isPlaying && !(amHost() && extMode())) {
    suppressEvents = true;
    if (state.isPlaying) {
      widget.seekTo(Math.max(0, expectedPosition(state)));
      widget.play();
    } else {
      widget.pause();
    }
    setTimeout(() => (suppressEvents = false), 800);
  }
});

socket.on("jam:participants", ({ participants, hostId }) => {
  if (!state) return;
  state.participants = participants;
  state.hostId = hostId;
  render();
});

socket.on("connect", syncClock);

/* ---------- join flow ---------- */
function join(name) {
  socket.emit("jam:join", { code, name, hostKey }, async (res) => {
    if (res.error) {
      $("joinError").textContent = res.error;
      $("joinError").hidden = false;
      return;
    }
    myId = res.you;
    state = res.state;
    $("joinOverlay").remove();
    syncClock();
    render();
    if (state.currentIndex !== -1) await applyPlayback(state);
  });
}

const savedName =
  localStorage.getItem("jam:name") || sessionStorage.getItem("jam:name");
if (savedName) {
  $("joinName").value = savedName;
  join(savedName); // auto-join: known person, skip the overlay
}

$("joinGo").onclick = () => {
  const name = $("joinName").value.trim();
  if (!name) {
    $("joinError").textContent = "Enter your name.";
    $("joinError").hidden = false;
    return;
  }
  localStorage.setItem("jam:name", name);
  join(name);
};

/* ---------- controls ---------- */
$("addBtn").onclick = () => {
  const url = $("trackUrl").value.trim();
  if (!url) return;
  $("queueError").hidden = true;
  socket.emit("jam:queue:add", { url }, (res) => {
    if (res?.error) {
      $("queueError").textContent = res.error;
      $("queueError").hidden = false;
    } else {
      $("trackUrl").value = "";
      toast("Track added");
    }
  });
};

$("trackUrl").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("addBtn").click();
});

$("nextBtn").onclick = () => socket.emit("jam:next");

$("copyBtn").onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast("Invite link copied");
  } catch {
    toast("Copy failed — share the URL from the address bar");
  }
};

const copyKeyBtn = $("copyKeyBtn");
if (copyKeyBtn) {
  copyKeyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(hostKey);
      toast("Host key copied — paste it in the extension");
    } catch {
      toast("Copy failed");
    }
  };
}


/* ---------- mobile autoplay rescue ---------- */
/* Mobile browsers often block programmatic play. If the room says "playing"
   but our widget is paused, show a tap-to-start banner. The tap is a user
   gesture, so play() succeeds. */
const banner = document.createElement("button");
banner.id = "audioBanner";
banner.textContent = "🔊 Tap to start audio";
banner.className = "audio-banner";
banner.hidden = true;
document.body.appendChild(banner);

banner.onclick = () => {
  if (!widget || !state) return;
  suppressEvents = true;
  widget.seekTo(Math.max(0, expectedPosition(state)));
  widget.play();
  setTimeout(() => (suppressEvents = false), 800);
  banner.hidden = true;
};

setInterval(() => {
  if (!state || !widget || !state.isPlaying) {
    banner.hidden = true;
    return;
  }
  // host in ext mode listens on soundcloud.com - widget is meant to be paused
  if (amHost() && extMode()) {
    banner.hidden = true;
    return;
  }
  widget.isPaused((paused) => {
    banner.hidden = !paused;
  });
}, 3000);


/* ---------- live search ---------- */
const resultsEl = $("searchResults");
let searchTimer = null;
let lastQuery = "";

const looksLikeUrl = (s) => /^https?:\/\//i.test(s.trim());

function hideResults() {
  resultsEl.hidden = true;
  resultsEl.innerHTML = "";
  lastQuery = "";
}

function fmtDur(ms) {
  if (!ms) return "";
  const s = Math.round(ms / 1000);
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
}

function addTrackByUrl(url, fromSearch) {
  socket.emit("jam:queue:add", { url }, (res) => {
    if (res?.error) {
      $("queueError").textContent = res.error;
      $("queueError").hidden = false;
    } else {
      if (fromSearch) { $("trackUrl").value = ""; hideResults(); }
      toast("Track added");
    }
  });
}

function renderResults(tracks) {
  resultsEl.innerHTML = "";
  if (!tracks.length) {
    const li = document.createElement("li");
    li.className = "no-results";
    li.textContent = "No tracks found";
    resultsEl.appendChild(li);
  } else {
    tracks.forEach((t) => {
      const li = document.createElement("li");

      const img = document.createElement("img");
      img.src = t.artwork || "";
      img.alt = "";

      const meta = document.createElement("div");
      meta.className = "meta";
      const title = document.createElement("div");
      title.className = "title";
      title.textContent = t.title;
      const author = document.createElement("div");
      author.className = "author";
      author.textContent = t.author + (t.durationMs ? " \u00b7 " + fmtDur(t.durationMs) : "");
      meta.append(title, author);

      li.append(img, meta);
      li.onclick = () => addTrackByUrl(t.url, true);
      resultsEl.appendChild(li);
    });
  }
  resultsEl.hidden = false;
}

$("trackUrl").addEventListener("input", () => {
  const q = $("trackUrl").value.trim();
  clearTimeout(searchTimer);
  if (q.length < 2 || looksLikeUrl(q)) { hideResults(); return; }
  searchTimer = setTimeout(async () => {
    if (q === lastQuery) return;
    lastQuery = q;
    try {
      const res = await fetch("/api/search?q=" + encodeURIComponent(q));
      const data = await res.json();
      if ($("trackUrl").value.trim() !== q) return; // stale response
      if (data.error) {
        $("queueError").textContent = data.error;
        $("queueError").hidden = false;
        hideResults();
      } else {
        $("queueError").hidden = true;
        renderResults(data.tracks);
      }
    } catch { hideResults(); }
  }, 350);
});

document.addEventListener("click", (e) => {
  if (!resultsEl.contains(e.target) && e.target !== $("trackUrl")) hideResults();
});
