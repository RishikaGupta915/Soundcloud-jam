const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const fs = require("fs");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));
app.get("/jam/:code", (_req, res) =>
  res.sendFile(path.join(__dirname, "public", "jam.html"))
);

// ---------- In-memory rooms ----------
const rooms = new Map();
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no confusing chars

// extension broadcast takes priority over web-host controls for this long
const EXT_PRIORITY_MS = 10000;

function makeCode() {
  let code;
  do {
    code = Array.from(
      { length: 4 },
      () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]
    ).join("");
  } while (rooms.has(code));
  return code;
}

function currentPosition(room) {
  if (!room.isPlaying) return room.positionMs;
  return room.positionMs + (Date.now() - room.updatedAt);
}

function setPlayback(room, positionMs, isPlaying) {
  room.positionMs = Math.max(0, positionMs || 0);
  room.isPlaying = isPlaying;
  room.updatedAt = Date.now();
}

function extActive(room) {
  return Date.now() - (room.lastBroadcastAt || 0) < EXT_PRIORITY_MS;
}

function participantList(room) {
  return [...room.participants.entries()].map(([id, p]) => ({
    id,
    name: p.name,
    isHost: id === room.hostId,
  }));
}

function publicState(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    extMode: extActive(room),
    linked: !!room.linked,
    queue: room.queue,
    currentIndex: room.currentIndex,
    isPlaying: room.isPlaying,
    positionMs: currentPosition(room),
    serverTime: Date.now(),
    participants: participantList(room),
  };
}

function broadcastState(room) {
  io.to(room.code).emit("jam:state", publicState(room));
}

async function resolveTrack(url) {
  const clean = (url || "").trim();
  if (!/^https?:\/\/(on\.)?soundcloud\.com\//i.test(clean)) {
    throw new Error("That doesn't look like a SoundCloud link.");
  }
  const res = await fetch(
    `https://soundcloud.com/oembed?url=${encodeURIComponent(clean)}&format=json`
  );
  if (!res.ok) throw new Error("Couldn't find that track on SoundCloud.");
  const data = await res.json();
  return {
    id: crypto.randomBytes(4).toString("hex"),
    url: clean,
    title: data.title || clean,
    author: data.author_name || "",
    artwork: data.thumbnail_url || "",
  };
}

// ---------- SoundCloud search (scrapes a public client_id, no API key) ----------
let scClientId = null;

async function findClientId() {
  const home = await fetch("https://soundcloud.com/").then((r) => r.text());
  const scripts = [...home.matchAll(/<script[^>]+src="(https:\/\/a-v2\.sndcdn\.com[^"]+)"/g)]
    .map((m) => m[1]);
  for (const src of scripts.reverse()) {
    try {
      const js = await fetch(src).then((r) => r.text());
      const m =
        js.match(/client_id\s*:\s*"([a-zA-Z0-9]{32})"/) ||
        js.match(/client_id=([a-zA-Z0-9]{32})/);
      if (m) return m[1];
    } catch {}
  }
  throw new Error("client_id not found");
}

async function scSearch(q, cid) {
  const r = await fetch(
    "https://api-v2.soundcloud.com/search/tracks?q=" +
      encodeURIComponent(q) + "&client_id=" + cid + "&limit=12"
  );
  if (!r.ok) { const e = new Error("search http " + r.status); e.status = r.status; throw e; }
  return r.json();
}

app.get("/api/search", async (req, res) => {
  const q = (req.query.q || "").trim();
  if (q.length < 2) return res.json({ tracks: [] });
  try {
    if (!scClientId) scClientId = await findClientId();
    let data;
    try {
      data = await scSearch(q, scClientId);
    } catch (e) {
      if (e.status === 401 || e.status === 403) {
        scClientId = await findClientId(); // stale id - refresh once
        data = await scSearch(q, scClientId);
      } else throw e;
    }
    res.json({
      tracks: (data.collection || [])
        .filter((t) => t.permalink_url)
        .map((t) => ({
          url: t.permalink_url,
          title: t.title || "",
          author: (t.user && t.user.username) || "",
          artwork: (t.artwork_url || (t.user && t.user.avatar_url) || "")
            .replace("-large", "-t120x120"),
          durationMs: t.duration || 0,
        })),
    });
  } catch (err) {
    console.log("[search] failed:", err.message);
    res.status(502).json({ error: "Search unavailable right now - paste a link instead." });
  }
});

// ---------- REST: create a session ----------
app.post("/api/sessions", (_req, res) => {
  const code = makeCode();
  const hostKey = crypto.randomBytes(16).toString("hex");
  rooms.set(code, {
    code,
    hostKey,
    hostId: null,
    participants: new Map(),
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    positionMs: 0,
    updatedAt: Date.now(),
    lastBroadcastAt: 0,
    pendingCommands: [],
    guestOverrideUntil: 0,
    emptyTimer: null,
  });
  res.json({ code, hostKey });
});

// ---------- REST: create a LINKED (persistent, co-host) room ----------
app.post("/api/links", (_req, res) => {
  const code = makeCode();
  const hostKey = crypto.randomBytes(16).toString("hex");
  rooms.set(code, {
    code,
    hostKey,
    linked: true,
    hostId: null,
    participants: new Map(),
    queue: [],
    currentIndex: -1,
    isPlaying: false,
    positionMs: 0,
    updatedAt: Date.now(),
    lastBroadcastAt: 0,
    pendingCommands: [],
    guestOverrideUntil: 0,
    emptyTimer: null,
  });
  saveLinks();
  res.json({ code, hostKey });
});

// ---------- REST: extension polls for remote commands (linked mode) ----------
app.get("/api/commands", (req, res) => {
  const room = rooms.get((req.query.code || "").toUpperCase());
  if (!room) return res.status(404).json({ error: "Jam not found" });
  if (req.query.hostKey !== room.hostKey) return res.status(403).json({ error: "Bad host key" });
  const commands = room.pendingCommands || [];
  room.pendingCommands = [];
  res.json({ commands });
});

// ---------- REST: debug status ----------
app.get("/api/status", (_req, res) => {
  res.json({
    rooms: [...rooms.values()].map((r) => ({
      code: r.code,
      participants: participantList(r),
      queueLength: r.queue.length,
      currentTrack: r.queue[r.currentIndex]?.title || null,
      isPlaying: r.isPlaying,
      positionMs: currentPosition(r),
      extActive: extActive(r),
      lastBroadcastAgoMs: r.lastBroadcastAt ? Date.now() - r.lastBroadcastAt : null,
    })),
  });
});

// ---------- REST: extension broadcast (auto-detect mode) ----------
// The browser extension posts whatever the host is playing on soundcloud.com.
app.post("/api/broadcast", (req, res) => {
  const { code, hostKey, trackUrl, title, author, artwork, positionMs, isPlaying } =
    req.body || {};

  const room = rooms.get((code || "").toUpperCase());
  if (!room) return res.status(404).json({ error: "Jam not found" });
  if (hostKey !== room.hostKey) return res.status(403).json({ error: "Bad host key" });
  if (!trackUrl) return res.status(400).json({ error: "No track" });

  room.lastBroadcastAt = Date.now();
  console.log(`[broadcast] ${code} "${title || trackUrl}" pos=${Math.round((positionMs||0)/1000)}s playing=${!!isPlaying}`);

  const current = room.queue[room.currentIndex];
  const trackChanged = !current || current.url !== trackUrl;
  const overrideActive = Date.now() < (room.guestOverrideUntil || 0);
  const effectivePlaying = overrideActive && !trackChanged ? room.isPlaying : !!isPlaying;

  if (trackChanged) {
    // reuse the track if it's already in the queue, else append it
    let idx = room.queue.findIndex((t) => t.url === trackUrl);
    if (idx === -1) {
      room.queue.push({
        id: crypto.randomBytes(4).toString("hex"),
        url: trackUrl,
        title: title || trackUrl,
        author: author || "",
        artwork: artwork || "",
      });
      idx = room.queue.length - 1;
    }
    room.currentIndex = idx;
    setPlayback(room, positionMs, effectivePlaying);
    broadcastState(room);
  } else {
    // same track: just keep position/play state fresh
    const wasPlaying = room.isPlaying;
    setPlayback(room, positionMs, effectivePlaying);
    if (wasPlaying !== room.isPlaying) {
      broadcastState(room); // play/pause flip - full state so UI updates
    } else {
      io.to(room.code).emit("jam:tick", {
        positionMs: room.positionMs,
        isPlaying: room.isPlaying,
        serverTime: Date.now(),
      });
    }
  }

  res.json({ ok: true, listeners: room.participants.size });
});

// ---------- WebSocket ----------
io.on("connection", (socket) => {
  let room = null;
  const isHost = () => room && room.hostId === socket.id;
  // web-host controls are ignored while the extension is driving
  const canControl = () =>
    room && (room.linked ? room.participants.has(socket.id) : isHost() && !extActive(room));
  // in linked mode, remote actions are queued for the host's extension to
  // apply to the real soundcloud.com tab
  const queueCmd = (action) => {
    if (!room.linked || !extActive(room)) return;
    room.pendingCommands.push({ action });
    room.guestOverrideUntil = Date.now() + 8000;
  };

  // clock sync for clients
  socket.on("ping:time", (_d, cb) => typeof cb === "function" && cb(Date.now()));

  socket.on("jam:join", ({ code, name, hostKey }, cb) => {
    const r = rooms.get((code || "").toUpperCase());
    if (!r) return cb && cb({ error: "Jam not found. Check the code." });

    room = r;
    if (r.emptyTimer) {
      clearTimeout(r.emptyTimer);
      r.emptyTimer = null;
    }
    r.participants.set(socket.id, { name: (name || "Guest").slice(0, 24) });
    if (hostKey && hostKey === r.hostKey) r.hostId = socket.id; // creator reclaims host
    if (!r.hostId) r.hostId = socket.id; // fallback: first joiner hosts

    socket.join(r.code);
    console.log(`[join] ${r.code} ${name || "Guest"} (${r.participants.size} in room)`);
    cb && cb({ you: socket.id, state: publicState(r) });
    io.to(r.code).emit("jam:participants", {
      participants: participantList(r),
      hostId: r.hostId,
    });
  });

  socket.on("jam:play", ({ positionMs }) => {
    if (!canControl()) return;
    setPlayback(room, positionMs, true);
    queueCmd("play");
    broadcastState(room);
  });

  socket.on("jam:pause", ({ positionMs }) => {
    if (!canControl()) return;
    setPlayback(room, positionMs, false);
    queueCmd("pause");
    broadcastState(room);
  });

  // host heartbeat - keeps everyone's drift math honest
  socket.on("jam:position", ({ positionMs, isPlaying }) => {
    if (!canControl()) return;
    setPlayback(room, positionMs, isPlaying);
    socket.to(room.code).emit("jam:tick", {
      positionMs: room.positionMs,
      isPlaying: room.isPlaying,
      serverTime: Date.now(),
    });
  });

  socket.on("jam:next", () => {
    if (!canControl()) return;
    if (room.currentIndex < room.queue.length - 1) {
      room.currentIndex++;
      setPlayback(room, 0, true);
    } else {
      setPlayback(room, 0, false); // end of queue
    }
    broadcastState(room);
  });

  socket.on("jam:playIndex", ({ index }) => {
    if (!canControl()) return;
    if (index < 0 || index >= room.queue.length) return;
    room.currentIndex = index;
    setPlayback(room, 0, true);
    broadcastState(room);
  });

  socket.on("jam:queue:add", async ({ url }, cb) => {
    if (!room) return;
    try {
      const track = await resolveTrack(url);
      room.queue.push(track);
      // first track ever -> start playing it (unless extension is driving)
      if (room.currentIndex === -1 && !extActive(room)) {
        room.currentIndex = 0;
        setPlayback(room, 0, true);
      }
      cb && cb({ ok: true });
      broadcastState(room);
    } catch (err) {
      cb && cb({ error: err.message });
    }
  });

  socket.on("jam:queue:remove", ({ id }) => {
    if (!isHost()) return;
    const idx = room.queue.findIndex((t) => t.id === id);
    if (idx === -1) return;
    if (idx === room.currentIndex && extActive(room)) return; // can't remove the live track
    room.queue.splice(idx, 1);
    if (idx < room.currentIndex) {
      room.currentIndex--;
    } else if (idx === room.currentIndex) {
      if (room.currentIndex >= room.queue.length) {
        room.currentIndex = room.queue.length - 1;
      }
      setPlayback(room, 0, room.currentIndex !== -1 && room.isPlaying);
    }
    broadcastState(room);
  });

  socket.on("disconnect", () => {
    if (!room) return;
    room.participants.delete(socket.id);

    if (room.hostId === socket.id) {
      // promote the longest-present participant
      room.hostId = room.participants.keys().next().value || null;
    }

    if (room.participants.size === 0) {
      if (!room.linked) {
        const r = room;
        r.emptyTimer = setTimeout(() => {
          if (r.participants.size === 0) rooms.delete(r.code);
        }, 5 * 60 * 1000); // keep room alive 5 min
      }
    } else {
      io.to(room.code).emit("jam:participants", {
        participants: participantList(room),
        hostId: room.hostId,
      });
    }
  });
});

// ---------- linked-room persistence ----------
const LINKS_FILE = process.env.LINKS_FILE || path.join(__dirname, "links.json");

function saveLinks() {
  const links = [...rooms.values()]
    .filter((r) => r.linked)
    .map((r) => ({ code: r.code, hostKey: r.hostKey }));
  try { fs.writeFileSync(LINKS_FILE, JSON.stringify(links)); } catch {}
}

function loadLinks() {
  try {
    const links = JSON.parse(fs.readFileSync(LINKS_FILE, "utf8"));
    for (const l of links) {
      if (rooms.has(l.code)) continue;
      rooms.set(l.code, {
        code: l.code,
        hostKey: l.hostKey,
        linked: true,
        hostId: null,
        participants: new Map(),
        queue: [],
        currentIndex: -1,
        isPlaying: false,
        positionMs: 0,
        updatedAt: Date.now(),
        lastBroadcastAt: 0,
        pendingCommands: [],
        guestOverrideUntil: 0,
        emptyTimer: null,
      });
    }
    if (links.length) console.log(`[boot] restored ${links.length} linked room(s)`);
  } catch {}
}
loadLinks();

server.listen(PORT, () => {
  console.log(`Jam server running on http://localhost:${PORT}`);
});
