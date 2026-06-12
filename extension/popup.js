const $ = (id) => document.getElementById(id);

function renderStatus(enabled) {
  $("toggle").textContent = enabled ? "Stop broadcasting" : "Start broadcasting";
  $("toggle").className = enabled ? "stop" : "";
  $("status").textContent = enabled
    ? "Broadcasting your SoundCloud to the jam"
    : "Not broadcasting";
  $("status").className = enabled ? "status on" : "status";
}

chrome.storage.local.get(["serverUrl", "code", "hostKey", "enabled"], (v) => {
  $("serverUrl").value = v.serverUrl || "http://localhost:3000";
  $("code").value = v.code || "";
  $("hostKey").value = v.hostKey || "";
  renderStatus(!!v.enabled);
});

$("toggle").onclick = () => {
  chrome.storage.local.get(["enabled"], (v) => {
    const enabled = !v.enabled;
    chrome.storage.local.set({
      serverUrl: $("serverUrl").value.trim(),
      code: $("code").value.trim().toUpperCase(),
      hostKey: $("hostKey").value.trim(),
      enabled,
    });
    renderStatus(enabled);
  });
};
