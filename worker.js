// Cloudflare Worker: Discogs proxy for the stock receiving page.
// Secrets/variables (Worker > Settings > Variables and Secrets):
//   DISCOGS_TOKEN    (secret)  your Discogs personal access token
//   ALLOWED_ORIGIN   (text)    e.g. https://YOUR-USERNAME.github.io  (no path, no trailing slash)
//   DISCOGS_CONTACT  (text)    your email, goes into the User-Agent
const API = "https://api.discogs.com";
const SITE = "https://www.discogs.com";
const memo = new Map(); // best-effort cache per Worker instance

const digits = (s) => String(s || "").replace(/\D/g, "");
function variants(d) {
  const o = [d];
  if (d.length === 12) o.push("0" + d);
  else if (d.length === 13 && d[0] === "0") o.push(d.slice(1));
  return o;
}
function splitTitle(t) {
  const i = (t || "").indexOf(" - ");
  return i >= 0 ? [t.slice(0, i).trim(), t.slice(i + 3).trim()] : ["", (t || "").trim()];
}
function mapHit(h) {
  const [artist, title] = splitTitle(h.title);
  const uri = h.uri || "";
  return {
    discogs_id: h.id, artist, title, year: h.year || "",
    format: (h.format || []).join(", "), label: (h.label || []).join(", "),
    catalog_no: h.catno || "", country: h.country || "",
    genres: (h.genre || []).join(", "), styles: (h.style || []).join(", "),
    tracklist: "", discogs_url: uri.startsWith("/") ? SITE + uri : uri,
  };
}
function mapRelease(rel, id) {
  const fmts = [];
  for (const f of rel.formats || []) { if (f.name) fmts.push(f.name); for (const d of f.descriptions || []) fmts.push(d); }
  const labels = rel.labels || [];
  return {
    discogs_id: id,
    artist: (rel.artists || []).map((a) => a.name).join(", "),
    title: rel.title || "", year: rel.year || "",
    format: fmts.join(", "),
    label: labels.map((l) => l.name).join(", "),
    catalog_no: labels.map((l) => l.catno).filter(Boolean).join(", "),
    country: rel.country || "",
    genres: (rel.genres || []).join(", "), styles: (rel.styles || []).join(", "),
    tracklist: (rel.tracklist || []).filter((t) => (t.type_ || "track") === "track")
      .map((t) => `${t.position || ""} ${t.title || ""}`.trim()).join(" | "),
    discogs_url: `${SITE}/release/${id}`,
  };
}

async function discogs(env, path, params) {
  const url = API + path + (params ? "?" + new URLSearchParams(params) : "");
  const headers = {
    Authorization: `Discogs token=${env.DISCOGS_TOKEN}`,
    "User-Agent": `StockReceiving/0.1 +${env.DISCOGS_CONTACT || "contact-not-set"}`,
    Accept: "application/json",
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(url, { headers });
    if (r.status === 429 && attempt < 2) { await new Promise((res) => setTimeout(res, 2000 * (attempt + 1))); continue; }
    return r;
  }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGIN || "*";
    const cors = {
      "Access-Control-Allow-Origin": allowed === "*" ? "*" : allowed,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (allowed !== "*" && origin && origin !== allowed) return json({ status: "error", error: "Origin not allowed." }, 403);
    if (!env.DISCOGS_TOKEN) return json({ status: "auth_error", error: "DISCOGS_TOKEN is not set on the Worker." }, 500);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "");
    try {
      if (path === "/health") return json({ ok: true });

      if (path === "/lookup") {
        const d = digits(url.searchParams.get("barcode"));
        if (d.length < 8 || d.length > 14) return json({ status: "invalid_barcode", barcode: d, candidates: [] });
        if (memo.has(d)) return json(memo.get(d));
        let hits = [];
        const seen = new Set();
        for (const v of variants(d)) {
          const r = await discogs(env, "/database/search", { barcode: v, type: "release", per_page: "25" });
          if (r.status === 401 || r.status === 403) return json({ status: "auth_error", barcode: d, candidates: [], error: `Discogs returned ${r.status}. Check the token.` });
          if (r.status === 429) return json({ status: "rate_limited", barcode: d, candidates: [], error: "Discogs rate limit reached. Try again in a minute." });
          if (!r.ok) return json({ status: "error", barcode: d, candidates: [], error: `Discogs returned ${r.status}.` });
          const data = await r.json();
          for (const h of data.results || []) if (!seen.has(h.id)) { seen.add(h.id); hits.push(h); }
          if (hits.length) break;
        }
        let out;
        if (!hits.length) out = { status: "no_match", barcode: d, candidates: [] };
        else if (hits.length === 1) {
          let match = mapHit(hits[0]);
          const rr = await discogs(env, `/releases/${hits[0].id}`);
          if (rr.ok) match = mapRelease(await rr.json(), hits[0].id);
          out = { status: "ok", barcode: d, match, candidates: [] };
        } else out = { status: "multiple_matches", barcode: d, candidates: hits.map(mapHit) };
        memo.set(d, out);
        return json(out);
      }

      if (path === "/search") {
        const q = (url.searchParams.get("q") || "").trim();
        if (!q) return json({ status: "ok", candidates: [] });
        const r = await discogs(env, "/database/search", { q, type: "release", per_page: "10" });
        if (r.status === 429) return json({ status: "rate_limited", candidates: [], error: "Discogs rate limit reached. Try again in a minute." });
        if (!r.ok) return json({ status: "error", candidates: [], error: `Discogs returned ${r.status}.` });
        const data = await r.json();
        return json({ status: "ok", candidates: (data.results || []).map(mapHit) });
      }

      const m = /^\/release\/(\d+)$/.exec(path);
      if (m) {
        const r = await discogs(env, `/releases/${m[1]}`);
        if (!r.ok) return json({ error: `Discogs returned ${r.status}.` }, r.status === 404 ? 404 : 502);
        return json(mapRelease(await r.json(), Number(m[1])));
      }
      return json({ error: "Not found." }, 404);
    } catch (e) {
      return json({ status: "error", candidates: [], error: "Lookup failed: " + (e && e.message ? e.message : e) }, 502);
    }
  },
};
