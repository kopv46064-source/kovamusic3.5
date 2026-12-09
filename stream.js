// api/stream.js — Vercel Serverless Full-Audio Resolver & Byte-Range Stream Proxy
export const config = {
  runtime: 'nodejs',
  maxDuration: 30
};

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.ducks.party',
  'https://pipedapi.reallyaweso.me'
];

const INVIDIOUS_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://iv.datura.network',
  'https://invidious.private.coffee',
  'https://yt.artemislena.eu'
];

async function fetchWithTimeout(url, options = {}, ms = 5000) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    clearTimeout(id);
    return res;
  } catch (e) {
    clearTimeout(id);
    throw e;
  }
}

async function getRawAudioUrl(videoId) {
  const tasks = [
    ...PIPED_INSTANCES.map(async (base) => {
      const res = await fetchWithTimeout(`${base}/streams/${videoId}`, {}, 4800);
      if (!res.ok) throw new Error('Piped HTTP ' + res.status);
      const data = await res.json();
      const streams = (data.audioStreams || []).filter(s => s.url);
      const best =
        streams.filter(s => s.mimeType?.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
        streams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      if (!best?.url) throw new Error('Empty Piped stream');
      return best.url;
    }),
    ...INVIDIOUS_INSTANCES.map(async (base) => {
      const res = await fetchWithTimeout(`${base}/api/v1/videos/${videoId}`, {}, 4800);
      if (!res.ok) throw new Error('Invidious HTTP ' + res.status);
      const data = await res.json();
      const formats = (data.adaptiveFormats || []).filter(f => f.type?.startsWith('audio/') && f.url);
      const best =
        formats.filter(f => f.type.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
        formats.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
      if (!best?.url) throw new Error('Empty Invidious stream');
      return best.url;
    })
  ];

  return Promise.any(tasks);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const { v } = req.query;
  if (!v || !/^[a-zA-Z0-9_-]{11}$/.test(v)) {
    return res.status(400).json({ error: 'Invalid videoId' });
  }

  try {
    const audioUrl = await getRawAudioUrl(v);
    const upstreamHeaders = {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'
    };
    if (req.headers.range) {
      upstreamHeaders['Range'] = req.headers.range;
    }

    const upstream = await fetchWithTimeout(audioUrl, { headers: upstreamHeaders }, 12000);
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: 'Upstream stream rejected: ' + upstream.status });
    }

    res.status(upstream.status);
    const forwardHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    for (const h of forwardHeaders) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (!upstream.headers.get('accept-ranges')) {
      res.setHeader('Accept-Ranges', 'bytes');
    }

    if (!upstream.body) return res.end();

    const reader = upstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    res.status(503).json({ error: 'All upstream audio nodes busy', detail: String(err?.message || err) });
  }
}
