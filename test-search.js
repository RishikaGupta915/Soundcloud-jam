(async () => {
  const t0 = Date.now();
  const res = await fetch("http://localhost:3000/api/search?q=" + encodeURIComponent(process.argv[2] || "odesza"));
  const data = await res.json();
  console.log("status:", res.status, "took:", Date.now() - t0 + "ms");
  if (data.error) return console.log("error:", data.error);
  for (const t of data.tracks.slice(0, 5)) {
    console.log("-", t.title, "|", t.author, "|", t.url);
  }
  console.log("total results:", data.tracks.length);
})().catch((e) => { console.error("failed:", e.message); process.exit(1); });
