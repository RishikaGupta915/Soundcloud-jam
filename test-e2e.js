/* End-to-end test: simulates the full jam flow.
   - creates a room (like the host's browser)
   - two "phones" join via WebSocket (like friends tapping the invite link)
   - extension broadcasts (like host listening on soundcloud.com)
   - checks sync state, track changes, pause, late-joiner, host key rejection
*/
const { io } = require("socket.io-client");

const BASE = process.env.BASE || "http://localhost:3000";
let pass = 0, fail = 0;

function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(name, code, hostKey = null) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, { transports: ["websocket"] });
    const client = { name, socket, state: null, ticks: 0 };
    socket.on("jam:state", (s) => (client.state = s));
    socket.on("jam:tick", () => client.ticks++);
    socket.on("jam:participants", (p) => { if (client.state) { client.state.participants = p.participants; client.state.hostId = p.hostId; } });
    socket.on("connect", () => {
      socket.emit("jam:join", { code, name, hostKey }, (res) => {
        if (res.error) return reject(new Error(res.error));
        client.id = res.you;
        client.state = res.state;
        resolve(client);
      });
    });
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
}

async function broadcast(code, hostKey, body) {
  const res = await fetch(`${BASE}/api/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, hostKey, ...body }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

(async () => {
  console.log(`\nTesting against: ${BASE}\n`);

  // 1. create room
  console.log("1) Create room");
  const res = await fetch(`${BASE}/api/sessions`, { method: "POST" });
  const { code, hostKey } = await res.json();
  check("room created with 4-char code", code && code.length === 4, code);
  check("host key issued", !!hostKey);

  // 2. host + two friends join
  console.log("2) Host and two friends join");
  const host = await connect("Rishi", code, hostKey);
  const f1 = await connect("Aditi", code);
  const f2 = await connect("Karan", code);
  await sleep(300);
  check("host recognized as host", host.state.hostId === host.id);
  check("3 participants in room", f1.state.participants?.length === 3 ||
    host.state.participants?.length === 3);

  // 3. extension broadcast: host starts playing a track on soundcloud.com
  console.log("3) Extension broadcasts a playing track");
  const track1 = "https://soundcloud.com/forss/flickermood";
  let b = await broadcast(code, hostKey, {
    trackUrl: track1, title: "Flickermood", author: "Forss",
    positionMs: 5000, durationMs: 180000, isPlaying: true,
  });
  check("broadcast accepted", b.status === 200, JSON.stringify(b.body));
  check("server reports 3 listeners", b.body.listeners === 3);
  await sleep(400);
  check("friend 1 got the track", f1.state.queue?.[f1.state.currentIndex]?.url === track1);
  check("friend 2 sees playing state", f2.state.isPlaying === true);
  check("room flagged as extension mode", f1.state.extMode === true);

  // 4. position updates flow as ticks
  console.log("4) Position heartbeats reach guests");
  const ticksBefore = f1.ticks;
  await broadcast(code, hostKey, { trackUrl: track1, positionMs: 7000, isPlaying: true });
  await broadcast(code, hostKey, { trackUrl: track1, positionMs: 9000, isPlaying: true });
  await sleep(400);
  check("guests receive tick updates", f1.ticks > ticksBefore, `ticks=${f1.ticks}`);

  // 5. host pauses on soundcloud.com
  console.log("5) Host pauses");
  await broadcast(code, hostKey, { trackUrl: track1, positionMs: 9500, isPlaying: false });
  await sleep(400);
  check("friends see paused", f1.state.isPlaying === false && f2.state.isPlaying === false);

  // 6. host skips to a new track
  console.log("6) Host changes track");
  const track2 = "https://soundcloud.com/odesza/say-my-name-feat-zyra";
  await broadcast(code, hostKey, {
    trackUrl: track2, title: "Say My Name", author: "ODESZA",
    positionMs: 0, isPlaying: true,
  });
  await sleep(400);
  check("friends switched to new track",
    f2.state.queue?.[f2.state.currentIndex]?.url === track2);
  check("queue keeps history (2 tracks)", f1.state.queue?.length === 2);

  // 7. late joiner gets current state immediately
  console.log("7) Late joiner");
  const f3 = await connect("Maya", code);
  check("late joiner sees current track",
    f3.state.queue?.[f3.state.currentIndex]?.url === track2);
  check("late joiner sees playing + position",
    f3.state.isPlaying === true && typeof f3.state.positionMs === "number");

  // 8. security: wrong host key rejected
  console.log("8) Security");
  b = await broadcast(code, "wrong-key", { trackUrl: track1, positionMs: 0, isPlaying: true });
  check("bad host key rejected (403)", b.status === 403);
  b = await broadcast("ZZZZ", hostKey, { trackUrl: track1, positionMs: 0, isPlaying: true });
  check("unknown room rejected (404)", b.status === 404);

  // 9. guests can't control playback
  console.log("9) Guest can't hijack playback");
  f1.socket.emit("jam:pause", { positionMs: 0 });
  await sleep(400);
  check("guest pause ignored", f2.state.isPlaying === true);

  // 10. anyone can still add to queue by link
  console.log("10) Queue add by link still works");
  await new Promise((resolve) => {
    f1.socket.emit("jam:queue:add",
      { url: "https://soundcloud.com/forss/in-paradisum" },
      (r) => { check("guest added a track by link", r?.ok === true, r?.error); resolve(); });
  });
  await sleep(300);
  check("queue grew to 3", f2.state.queue?.length === 3);

  // 11. disconnect handling
  console.log("11) Host disconnect -> handoff");
  host.socket.disconnect();
  await sleep(500);
  check("host role handed to a friend",
    f1.state.hostId === f1.id || f2.state.hostId === f2.id || f3.state.hostId === f3.id);

  [f1, f2, f3].forEach((c) => c.socket.disconnect());

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("Test run crashed:", e.message);
  process.exit(1);
});
