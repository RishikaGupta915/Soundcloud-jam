/* Watches the SoundCloud page and reports what's playing.
   Reads the player UI - no SoundCloud internals, just the DOM. */

let lastSent = null;

function text(sel) {
  const el = document.querySelector(sel);
  return el ? el.textContent.trim() : "";
}

/* "1:23" or "12:03:45" -> ms */
function timeToMs(str) {
  if (!str) return 0;
  const parts = str.split(":").map((n) => parseInt(n, 10) || 0);
  let ms = 0;
  for (const p of parts) ms = ms * 60 + p;
  return ms * 1000;
}

function readPlayer() {
  const playBtn = document.querySelector(".playControls .playControl");
  if (!playBtn) return null;

  const isPlaying = playBtn.classList.contains("playing");

  // current track link in the bottom player bar
  const titleLink = document.querySelector(
    ".playbackSoundBadge__titleLink"
  );
  if (!titleLink) return null;

  // href is like /artist/track (sometimes with ?in=playlist...)
  const href = titleLink.getAttribute("href") || "";
  const cleanPath = href.split("?")[0];
  if (!cleanPath || cleanPath === "/") return null;

  const trackUrl = "https://soundcloud.com" + cleanPath;
  const title = titleLink.getAttribute("title") || titleLink.textContent.trim();
  const author = text(".playbackSoundBadge__lightLink");

  const positionMs = timeToMs(
    text(".playbackTimeline__timePassed span[aria-hidden]") ||
      text(".playbackTimeline__timePassed")
  );
  const durationMs = timeToMs(
    text(".playbackTimeline__duration span[aria-hidden]") ||
      text(".playbackTimeline__duration")
  );

  const artworkEl = document.querySelector(
    ".playbackSoundBadge__avatar .image__full, .playbackSoundBadge__avatar span"
  );
  let artwork = "";
  if (artworkEl) {
    const bg = getComputedStyle(artworkEl).backgroundImage;
    const m = bg && bg.match(/url\("?(.*?)"?\)/);
    if (m) artwork = m[1];
  }

  return { trackUrl, title, author, artwork, positionMs, durationMs, isPlaying };
}

function tick() {
  const state = readPlayer();
  if (!state) return;

  // always send - the server dedupes. Continuous heartbeat means paused
  // state is re-asserted every 2s instead of being a single lossy message.
  lastSent = `${state.trackUrl}|${state.isPlaying}`;
  chrome.runtime.sendMessage({ type: "sc:state", state }).catch(() => {});
}

setInterval(tick, 2000);


/* ---- remote commands: friend pressed play/pause on their device ---- */
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "jam:command") return;
  const playBtn = document.querySelector(".playControls .playControl");
  if (!playBtn) return;
  const isPlaying = playBtn.classList.contains("playing");

  if (msg.action === "pause" && isPlaying) playBtn.click();
  if (msg.action === "play" && !isPlaying) playBtn.click();
});
