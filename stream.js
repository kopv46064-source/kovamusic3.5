// api/stream.js — CommonJS Vercel Full-Audio Proxy (Innertube + Invidious Local + Piped)
const INVIDIOUS_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://iv.datura.network',
  'https://invidious.private.coffee',
  'https://yt.artemislena.eu'
];

const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.ducks.party'
];

const INNERTUBE_CLIENTS = [
  {
    name: 'ANDROID_VR',
    clientName: 'ANDROID_VR',
    clientVersion: '1.56.21',
    headerId: '28',
    userAgent: 'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    bodyExtra: {
      deviceMake: 'Oculus',
      deviceModel: 'Quest 3',
      androidSdkVersion: 32,
      osName: 'Android',
      osVersion: '12L'
    }
  },
  {
    name: 'IOS',
    clientName: 'IOS',
    clientVersion: '19.45.4',
    headerId: '5',
    userAgent: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
    bodyExtra: {
      deviceMake: 'Apple',
      deviceModel: 'iPhone16,2',
      osName: 'iPhone',
      osVersion: '18.1.0.22B83'
    }
  },
  {
    name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
    clientVersion: '2.0',
    headerId: '85',
    userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/5.0 TV Safari/537.36',
    bodyExtra: {},
    thirdParty: { embedUrl: 'https://www.youtube.com/' }
  }
];

async function fetchWithTimeout(url, options = {}, ms = 4500) {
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

async function resolveViaInnertube(videoId, client) {
  const payload = {
    context: {
      client: {
        clientName: client.clientName,
        clientVersion: client.clientVersion,
        hl: 'id',
        gl: 'ID',
        ...client.bodyExtra
      },
      ...(client.thirdParty ? { thirdParty: client.thirdParty } : {})
    },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true
  };

  const res = await fetchWithTimeout(
    'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': client.userAgent,
        'X-YouTube-Client-Name': client.headerId,
        'X-YouTube-Client-Version': client.clientVersion,
        'Origin': 'https://www.youtube.com'
      },
      body: JSON.stringify(payload)
    },
    4000
  );

  if (!res.ok) throw new Error(`Innertube ${client.name} HTTP ${res.status}`);
  const data = await res.json();
  const formats = data?.streamingData?.adaptiveFormats || [];
  const audioFormats = formats.filter(f => f.url && f.mimeType && f.mimeType.startsWith('audio/'));
  const best =
    audioFormats.filter(f => f.mimeType.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    audioFormats.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

  if (!best?.url) throw new Error(`Innertube ${client.name} no direct url`);
  return { url: best.url, ua: client.userAgent };
}

async function resolveViaPiped(base, videoId) {
  const res = await fetchWithTimeout(`${base}/streams/${videoId}`, {}, 3500);
  if (!res.ok) throw new Error('Piped HTTP ' + res.status);
  const data = await res.json();
  const streams = (data.audioStreams || []).filter(s => s.url);
  const best =
    streams.filter(s => s.mimeType?.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    streams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  if (!best?.url) throw new Error('Empty Piped stream');
  return {
    url: best.url,
    ua: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'
  };
}

async function getCandidateStreams(videoId) {
  const candidates = [];

  const itResults = await Promise.allSettled(
    INNERTUBE_CLIENTS.map(c => resolveViaInnertube(videoId, c))
  );
  for (const r of itResults) {
    if (r.status === 'fulfilled' && r.value?.url) {
      candidates.push(r.value);
    }
  }

  const defaultUa = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36';
  for (const inv of INVIDIOUS_INSTANCES.slice(0, 3)) {
    candidates.push({
      url: `${inv}/latest_version?id=${videoId}&itag=140&local=true`,
      ua: defaultUa
    });
  }

  if (candidates.length <= 3) {
    const pipedResults = await Promise.allSettled(
      PIPED_INSTANCES.slice(0, 3).map(base => resolveViaPiped(base, videoId))
    );
    for (const r of pipedResults) {
      if (r.status === 'fulfilled' && r.value?.url) {
        candidates.push(r.value);
      }
    }
  }

  return candidates;
}

function buildUpstreamRange(clientRange) {
  const CHUNK_SIZE = 1572864; // 1.5 MB per chunk for fast Vercel Hobby streaming
  if (!clientRange) return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(clientRange.trim());
  if (!match) return clientRange;
  const start = parseInt(match[1], 10);
  const endStr = match[2];
  if (!endStr) {
    return `bytes=${start}-${start + CHUNK_SIZE - 1}`;
  }
  const end = parseInt(endStr, 10);
  if (end - start + 1 > CHUNK_SIZE) {
    return `bytes=${start}-${start + CHUNK_SIZE - 1}`;
  }
  return `bytes=${start}-${end}`;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const { v } = req.query;
  if (!v || !/^[a-zA-Z0-9_-]{11}$/.test(v)) {
    return res.status(400).json({ error: 'Invalid videoId' });
  }

  try {
    const candidates = await getCandidateStreams(v);
    const boundedRange = buildUpstreamRange(req.headers.range);

    let workingUpstream = null;
    for (const cand of candidates) {
      try {
        const headers = { 'User-Agent': cand.ua };
        if (boundedRange) headers['Range'] = boundedRange;

        const resp = await fetchWithTimeout(cand.url, { headers, redirect: 'follow' }, 4500);
        const ctype = (resp.headers.get('content-type') || '').toLowerCase();

        if ((resp.ok || resp.status === 206) && !ctype.includes('text/html') && !ctype.includes('application/json')) {
          workingUpstream = resp;
          break;
        }
      } catch (_) {}
    }

    if (!workingUpstream) {
      return res.status(502).json({ error: 'All upstream stream candidates failed' });
    }

    res.status(workingUpstream.status);
    const forwardHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    for (const h of forwardHeaders) {
      const val = workingUpstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (!workingUpstream.headers.get('accept-ranges')) {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    res.setHeader('Cache-Control', 'no-store');

    if (!workingUpstream.body) return res.end();

    const reader = workingUpstream.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(Buffer.from(value));
    }
    res.end();
  } catch (err) {
    res.status(503).json({ error: 'Stream proxy error', detail: String(err?.message || err) });
  }
};
