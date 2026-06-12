/* Linked-mode test: persistent room, guest control, command relay, override */
const { io } = require("socket.io-client");
const BASE = process.env.BASE || "http://localhost:3000";
let pass = 0, fail = 0;
const check = (n, c, x = "") => {
  if (c) { pass++; console.log(`  PASS  ${n}`); }
  else { fail++; console.log(`  FAIL  ${n} ${x}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(name, code, hostKey = null) {
  return new Promise((resolve, reject) => {
    const socket = io(BASE, { transports: ["websocket"] });
    const client = { name, socket, state: null };
    socket.on("jam:state", (s) => (client.state = s));
    socket.on("jam:participants", (p) => {
      if (client.state) { client.state.participants = p.participants; client.state.hostId = p.hostId; }
    });
    socket.on("connect", () => {
      socket.emit("jam:join", { code, name, hostKey }, (res) => {
        if (res.error) return reject(new Error(res.error));
        client.id = res.you;
        client.state = res.state;
        resolve(client);
      });
    });
    setTimeout(() => reject(new Error("timeout")), 5000);
  });
}

const broadcast = async (code, hostKey, body) => {
  const r = await fetch(`${BASE}/api/broadcast`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, hostKey, ...body }),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const getCommands = async (code, hostKey) => {
  const r = await fetch(`${BASE}/api/commands?code=${code}&hostKey=${hostKey}`);
  return r.json();
};

(async () => {
  console.log(`\nLinked-mode test against ${BASE}\n`);

  // 1. create linked room
  console.log("1) Linked room");
  let r = await fetch(`${BASE}/api/links`, { method: "POST" });
  const { code, hostKey } = await r.json();
  check("linked room created", !!code && !!hostKey, code);

  // 2. you (extension active) + iPhone friend join
  console.log("2) Join: you + iPhone friend");
  const me = await connect("Rishi", code, hostKey);
  const friend = await connect("Friend", code);
  await sleep(200);
  check("room flagged linked", friend.state.linked === true);

  // 3. your extension broadcasts a playing track
  console.log("3) You play on soundcloud.com");
  const t1 = "https://soundcloud.com/forss/flickermood";
  await broadcast(code, hostKey, {
    trackUrl: t1, title: "Flickermood", author: "Forss",
    positionMs: 3000, isPlaying: true,
  });
  await sleep(300);
  check("friend got track + playing", friend.state.isPlaying === true &&
    friend.state.queue?.[friend.state.currentIndex]?.url === t1);

  // 4. FRIEND pauses (the "vice versa") -> command queued for your extension
  console.log("4) Friend pauses from iPhone");
  friend.socket.emit("jam:pause", { positionMs: 4000 });
  await sleep(300);
  check("room state now paused", friend.state.isPlaying === false);
  let cmds = await getCommands(code, hostKey);
  check("pause command queued for extension",
    cmds.commands?.some((c) => c.action === "pause"), JSON.stringify(cmds));

  // 5. override: your tab still reports "playing" for a moment - must NOT undo pause
  console.log("5) Stale extension report can't undo friend's pause");
  await broadcast(code, hostKey, { trackUrl: t1, positionMs: 4500, isPlaying: true });
  await sleep(300);
  check("friend's pause survives stale report", friend.state.isPlaying === false);

  // 6. friend resumes
  console.log("6) Friend resumes");
  friend.socket.emit("jam:play", { positionMs: 4000 });
  await sleep(300);
  check("room playing again", friend.state.isPlaying === true);
  cmds = await getCommands(code, hostKey);
  check("play command queued", cmds.commands?.some((c) => c.action === "play"));

  // 7. persistence: room survives with zero participants
  console.log("7) Persistence");
  me.socket.disconnect();
  friend.socket.disconnect();
  await sleep(500);
  const again = await connect("Friend", code);
  check("linked room still alive after everyone left", again.state.code === code);
  check("queue history preserved", again.state.queue?.length >= 1);
  again.socket.disconnect();

  // 8. security
  console.log("8) Security");
  const bad = await fetch(`${BASE}/api/commands?code=${code}&hostKey=wrong`);
  check("commands endpoint rejects bad key", bad.status === 403);

  console.log(`\nResult: ${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("crashed:", e.message); process.exit(1); });
