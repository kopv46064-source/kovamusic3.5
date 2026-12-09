// api/stream.js — Cached Parallel Vercel Audio Proxy (LRU Cache + Innertube + Invidious + Piped)
const streamCache = new Map(); // videoId -> { url, ua, expiresAt }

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

async function fetchWithTimeout(url, options = {}, ms = 3000) {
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

async function getVisitorData(videoId) {
  try {
    const res = await fetchWithTimeout(`https://www.youtube.com/embed/${videoId}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
      }
    }, 2000);
    const html = await res.text();
    const m = html.match(/"visitorData":"([^"]+)"/);
    return m ? m[1] : null;
  } catch (_) {
    return null;
  }
}

async function resolveInnertubeClient(videoId, client, visitorData) {
  const clientObj = {
    clientName: client.clientName,
    clientVersion: client.clientVersion,
    hl: 'id',
    gl: 'ID',
    ...client.bodyExtra
  };
  if (visitorData) clientObj.visitorData = visitorData;

  const payload = {
    context: {
      client: clientObj,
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
        ...(visitorData ? { 'X-Goog-Visitor-Id': visitorData } : {}),
        'Origin': 'https://www.youtube.com'
      },
      body: JSON.stringify(payload)
    },
    2800
  );

  if (!res.ok) throw new Error('IT HTTP ' + res.status);
  const data = await res.json();
  const formats = data?.streamingData?.adaptiveFormats || [];
  const audioFormats = formats.filter(f => f.url && f.mimeType && f.mimeType.startsWith('audio/'));
  const best =
    audioFormats.filter(f => f.mimeType.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    audioFormats.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

  if (!best?.url) throw new Error('No direct IT url');
  return { url: best.url, ua: client.userAgent };
}

async function resolveInvidiousJson(base, videoId) {
  const res = await fetchWithTimeout(`${base}/api/v1/videos/${videoId}`, {}, 2600);
  if (!res.ok) throw new Error('Inv HTTP ' + res.status);
  const data = await res.json();
  const af = (data.adaptiveFormats || []).filter(f => f.type && f.type.startsWith('audio/'));
  if (!af.length) throw new Error('No inv formats');
  const best = af.filter(f => f.type.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || af[0];
  return {
    url: `${base}/latest_version?id=${videoId}&itag=${best.itag || 140}&local=true`,
    ua: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/128.0 Mobile Safari/537.36'
  };
}

async function resolvePipedStream(base, videoId) {
  const res = await fetchWithTimeout(`${base}/streams/${videoId}`, {}, 2600);
  if (!res.ok) throw new Error('Piped HTTP ' + res.status);
  const data = await res.json();
  const streams = (data.audioStreams || []).filter(s => s.url);
  const best =
    streams.filter(s => s.mimeType?.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    streams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  if (!best?.url) throw new Error('Empty Piped');
  return {
    url: best.url,
    ua: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/128.0 Mobile Safari/537.36'
  };
}

function buildUpstreamRange(clientRange) {
  // Generous 6 MB chunk prevents 13-second mid-song stalls while staying safe on Vercel memory
  const MAX_CHUNK = 6291456;
  if (!clientRange) return 'bytes=0-6291455';
  const match = /^bytes=(\d+)-(\d*)$/i.exec(clientRange.trim());
  if (!match) return clientRange;
  const start = parseInt(match[1], 10);
  const endStr = match[2];
  if (!endStr) return `bytes=${start}-${start + MAX_CHUNK - 1}`;
  const end = parseInt(endStr, 10);
  if (end - start + 1 > MAX_CHUNK) return `bytes=${start}-${start + MAX_CHUNK - 1}`;
  return `bytes=${start}-${end}`;
}

async function testAndFetchStream(videoId, candidatePromise, boundedRange) {
  const cand = await candidatePromise;
  const headers = { 'User-Agent': cand.ua };
  if (boundedRange) headers['Range'] = boundedRange;
  const resp = await fetchWithTimeout(cand.url, { headers, redirect: 'follow' }, 3000);
  const ctype = (resp.headers.get('content-type') || '').toLowerCase();
  if ((resp.ok || resp.status === 206) && !ctype.includes('text/html') && !ctype.includes('application/json')) {
    streamCache.set(videoId, { url: cand.url, ua: cand.ua, expiresAt: Date.now() + 25 * 60 * 1000 });
    return resp;
  }
  throw new Error('Bad upstream: ' + resp.status);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const { v } = req.query;
  if (!v || !/^[a-zA-Z0-9_-]{11}$/.test(v)) {
    return res.status(400).json({ error: 'Invalid videoId' });
  }

  try {
    const boundedRange = buildUpstreamRange(req.headers.range);
    let workingUpstream = null;

    // 1. Instant 0ms cache hit for subsequent range chunks & seeking (prevents 00:13 freeze!)
    const cached = streamCache.get(v);
    if (cached && cached.expiresAt > Date.now()) {
      try {
        workingUpstream = await testAndFetchStream(v, Promise.resolve(cached), boundedRange);
      } catch (_) {
        streamCache.delete(v);
      }
    }

    // 2. Parallel race across Innertube + Invidious + Piped if not cached
    if (!workingUpstream) {
      const visitorData = await getVisitorData(v);
      const clients = [
        {
          clientName: 'WEB_EMBEDDED_PLAYER',
          clientVersion: '1.20241201.00.00',
          headerId: '56',
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
          bodyExtra: {},
          thirdParty: { embedUrl: 'https://www.youtube.com/' }
        },
        {
          clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
          clientVersion: '2.0',
          headerId: '85',
          userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/5.0 TV Safari/537.36',
          bodyExtra: {},
          thirdParty: { embedUrl: 'https://www.youtube.com/' }
        },
        {
          clientName: 'ANDROID_VR',
          clientVersion: '1.56.21',
          headerId: '28',
          userAgent: 'com.google.android.apps.youtube.vr.oculus/1.56.21 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
          bodyExtra: { deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L' }
        },
        {
          clientName: 'IOS',
          clientVersion: '19.45.4',
          headerId: '5',
          userAgent: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
          bodyExtra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.1.0.22B83' }
        }
      ];

      const raceTasks = [
        ...clients.map(c => testAndFetchStream(v, resolveInnertubeClient(v, c, visitorData), boundedRange)),
        ...INVIDIOUS_INSTANCES.slice(0, 3).map(inv => testAndFetchStream(v, resolveInvidiousJson(inv, v), boundedRange)),
        ...PIPED_INSTANCES.slice(0, 3).map(base => testAndFetchStream(v, resolvePipedStream(base, v), boundedRange))
      ];

      workingUpstream = await Promise.any(raceTasks);
    }

    res.status(workingUpstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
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
    res.status(502).json({ error: 'Upstream audio unavailable', detail: String(err?.message || err) });
  }
};
