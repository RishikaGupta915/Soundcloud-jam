/* Relays player state from the SoundCloud tab to the jam server,
   and polls for remote commands (friend pressed play/pause) to apply
   back to the SoundCloud tab. */

let cfg = { serverUrl: "", code: "", hostKey: "", enabled: false };

chrome.storage.local.get(["serverUrl", "code", "hostKey", "enabled"], (v) => {
  cfg = { ...cfg, ...v };
});

chrome.storage.onChanged.addListener((changes) => {
  for (const k of Object.keys(changes)) cfg[k] = changes[k].newValue;
});

const base = () => cfg.serverUrl.replace(/\/$/, "");

/* ---- outbound: state reports from the content script ---- */
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "sc:state") return;
  if (!cfg.enabled || !cfg.serverUrl || !cfg.code || !cfg.hostKey) return;

  fetch(base() + "/api/broadcast", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: cfg.code,
      hostKey: cfg.hostKey,
      ...msg.state,
    }),
  }).catch(() => {});
});

/* ---- inbound: poll for remote commands every 2s ---- */
async function pollCommands() {
  if (!cfg.enabled || !cfg.serverUrl || !cfg.code || !cfg.hostKey) return;
  try {
    const res = await fetch(
      base() +
        `/api/commands?code=${encodeURIComponent(cfg.code)}&hostKey=${encodeURIComponent(cfg.hostKey)}`
    );
    if (!res.ok) return;
    const { commands } = await res.json();
    if (!commands || !commands.length) return;

    const tabs = await chrome.tabs.query({ url: "https://soundcloud.com/*" });
    if (!tabs.length) return;
    for (const cmd of commands) {
      chrome.tabs.sendMessage(tabs[0].id, { type: "jam:command", ...cmd }).catch(() => {});
    }
  } catch {}
}

setInterval(pollCommands, 2000);
