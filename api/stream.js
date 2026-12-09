// Vercel serverless function: /api/stream
//   ?q=kata kunci      -> { items: [{ videoId, title, author, thumbnail }] }
//   ?resolve=VIDEO_ID  -> { url: "/api/stream?v=VIDEO_ID" } (hanya kalau stream bisa di-resolve)
//   ?v=VIDEO_ID        -> proxy audio (support Range)
// Tanpa API key. Opsional: set env YOUTUBE_API_KEY untuk search lewat YouTube Data API v3.

const { Readable } = require('stream');

const YT = 'https://www.youtube.com/youtubei/v1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const PIPED = ['https://pipedapi.kavin.rocks', 'https://api.piped.private.coffee', 'https://pipedapi.adminforge.de', 'https://pipedapi.ducks.party'];
const INVIDIOUS = ['https://inv.nadeko.net', 'https://yewtu.be', 'https://invidious.nerdvpn.de'];

const CLIENTS = [
  {
    name: 'ANDROID',
    ua: 'com.google.android.youtube/19.09.37 (Linux; U; Android 11) gzip',
    client: { clientName: 'ANDROID', clientVersion: '19.09.37', androidSdkVersion: 30, hl: 'en', gl: 'US' },
  },
  {
    name: 'IOS',
    ua: 'com.google.ios.youtube/19.09.3 (iPhone14,3; U; CPU iOS 15_6 like Mac OS X)',
    client: { clientName: 'IOS', clientVersion: '19.09.3', deviceModel: 'iPhone14,3', hl: 'en', gl: 'US' },
  },
];

function withTimeout(ms) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return { signal: c.signal, done: () => clearTimeout(t) };
}

async function getJson(url, ms = 4000, opts = {}) {
  const t = withTimeout(ms);
  try {
    const r = await fetch(url, { ...opts, signal: t.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally {
    t.done();
  }
}

// ---------- SEARCH ----------
async function searchInnertube(q) {
  const t = withTimeout(5000);
  try {
    const r = await fetch(`${YT}/search?prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA, 'Accept-Language': 'id-ID,id;q=0.9' },
      body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: '2.20240726.00.00', hl: 'id', gl: 'ID' } }, query: q }),
      signal: t.signal,
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const sections = j?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const items = [];
    for (const s of sections) {
      for (const c of s?.itemSectionRenderer?.contents || []) {
        const v = c.videoRenderer;
        if (!v?.videoId) continue;
        items.push({
          videoId: v.videoId,
          title: (v.title?.runs || []).map(x => x.text).join(''),
          author: v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || '',
          thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        });
      }
    }
    if (!items.length) throw new Error('empty');
    return items;
  } finally {
    t.done();
  }
}

async function searchDataApi(q) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new Error('no key');
  const j = await getJson(
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=15&q=${encodeURIComponent(q)}&key=${key}`
  );
  const items = (j.items || []).map(i => ({
    videoId: i.id.videoId,
    title: i.snippet.title,
    author: i.snippet.channelTitle,
    thumbnail: i.snippet.thumbnails?.high?.url || `https://i.ytimg.com/vi/${i.id.videoId}/hqdefault.jpg`,
  }));
  if (!items.length) throw new Error('empty');
  return items;
}

async function searchPiped(q) {
  return Promise.any(
    PIPED.map(async n => {
      const j = await getJson(`${n}/search?q=${encodeURIComponent(q)}&filter=videos`);
      const items = (j.items || [])
        .filter(i => i.url && i.url.includes('v='))
        .map(i => ({
          videoId: i.url.split('v=')[1],
          title: i.title,
          author: i.uploaderName || '',
          thumbnail: i.thumbnail,
        }));
      if (!items.length) throw new Error('empty');
      return items;
    })
  );
}

async function searchInvidious(q) {
  return Promise.any(
    INVIDIOUS.map(async n => {
      const j = await getJson(`${n}/api/v1/search?q=${encodeURIComponent(q)}&type=video`);
      const items = (Array.isArray(j) ? j : [])
        .filter(i => i.videoId)
        .map(i => ({
          videoId: i.videoId,
          title: i.title,
          author: i.author || '',
          thumbnail: `https://i.ytimg.com/vi/${i.videoId}/hqdefault.jpg`,
        }));
      if (!items.length) throw new Error('empty');
      return items;
    })
  );
}

async function search(q) {
  return Promise.any([searchInnertube(q), searchDataApi(q), searchPiped(q), searchInvidious(q)]);
}

// ---------- STREAM URL RESOLVE ----------
async function resolveInnertube(id) {
  for (const c of CLIENTS) {
    try {
      const t = withTimeout(5000);
      const r = await fetch(`${YT}/player?prettyPrint=false`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': c.ua },
        body: JSON.stringify({
          context: { client: c.client },
          videoId: id,
          contentCheckOk: true,
          racyCheckOk: true,
        }),
        signal: t.signal,
      });
      t.done();
      if (!r.ok) continue;
      const j = await r.json();
      const fmts = (j?.streamingData?.adaptiveFormats || []).filter(
        f => f.url && /^audio\/mp4/.test(f.mimeType || '')
      );
      if (!fmts.length) continue;
      fmts.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      const best = fmts.find(f => f.itag === 140) || fmts[0];
      return { url: best.url, ua: c.ua, mime: 'audio/mp4' };
    } catch (_) {}
  }
  throw new Error('innertube fail');
}

async function resolveInvidious(id) {
  return Promise.any(
    INVIDIOUS.map(async n => {
      const u = `${n}/latest_version?id=${id}&itag=140&local=true`;
      const t = withTimeout(4000);
      try {
        const r = await fetch(u, { headers: { Range: 'bytes=0-1023' }, signal: t.signal });
        const ct = (r.headers.get('content-type') || '').toLowerCase();
        if ((r.ok || r.status === 206) && !ct.includes('html') && !ct.includes('json')) {
          return { url: u, ua: UA, mime: ct || 'audio/mp4' };
        }
        throw new Error('bad');
      } finally {
        t.done();
      }
    })
  );
}

async function resolvePiped(id) {
  return Promise.any(
    PIPED.map(async n => {
      const j = await getJson(`${n}/streams/${id}`, 4500);
      const a = (j.audioStreams || []).filter(s => /mp4|m4a/i.test(s.mimeType || s.format || ''));
      if (!a.length) throw new Error('none');
      a.sort((x, y) => (y.bitrate || 0) - (x.bitrate || 0));
      return { url: a[0].url, ua: UA, mime: 'audio/mp4' };
    })
  );
}

async function resolveStream(id) {
  return Promise.any([resolveInnertube(id), resolveInvidious(id), resolvePiped(id)]);
}

// ---------- HANDLER ----------
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const { q, v, resolve } = req.query || {};

  try {
    if (q) {
      const items = await search(String(q).slice(0, 200));
      res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=3600');
      return res.status(200).json({ items });
    }

    const id = String(v || resolve || '');
    if (!/^[\w-]{11}$/.test(id)) return res.status(400).json({ error: 'bad id' });

    const src = await resolveStream(id);

    if (resolve) {
      return res.status(200).json({ url: `/api/stream?v=${id}` });
    }

    const h = { 'User-Agent': src.ua, Range: req.headers.range || 'bytes=0-' };
    const up = await fetch(src.url, { headers: h });
    if (!up.ok && up.status !== 206) return res.status(502).json({ error: 'upstream ' + up.status });

    res.status(up.status === 206 ? 206 : 200);
    res.setHeader('Content-Type', (up.headers.get('content-type') || src.mime || 'audio/mp4').replace(/^video\//, 'audio/'));
    res.setHeader('Accept-Ranges', 'bytes');
    for (const k of ['content-length', 'content-range']) {
      const val = up.headers.get(k);
      if (val) res.setHeader(k, val);
    }
    res.setHeader('Cache-Control', 'no-store');

    const stream = Readable.fromWeb(up.body);
    req.on('close', () => stream.destroy());
    stream.on('error', () => res.end());
    stream.pipe(res);
  } catch (e) {
    res.status(502).json({ error: 'resolve failed' });
  }
};
