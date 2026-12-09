// api/stream.js — Fast Parallel Vercel Audio Proxy (VisitorData Innertube + Piped + Invidious)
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

async function fetchWithTimeout(url, options = {}, ms = 3200) {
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
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
      }
    }, 2200);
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
    3000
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

async function resolvePipedStream(base, videoId) {
  const res = await fetchWithTimeout(`${base}/streams/${videoId}`, {}, 2800);
  if (!res.ok) throw new Error('Piped HTTP ' + res.status);
  const data = await res.json();
  const streams = (data.audioStreams || []).filter(s => s.url);
  const best =
    streams.filter(s => s.mimeType?.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    streams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  if (!best?.url) throw new Error('Empty Piped');
  return {
    url: best.url,
    ua: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'
  };
}

function buildUpstreamRange(clientRange) {
  const CHUNK_SIZE = 1572864; // 1.5 MB chunk
  if (!clientRange) return 'bytes=0-1572863';
  const match = /^bytes=(\d+)-(\d*)$/i.exec(clientRange.trim());
  if (!match) return clientRange;
  const start = parseInt(match[1], 10);
  const endStr = match[2];
  if (!endStr) return `bytes=${start}-${start + CHUNK_SIZE - 1}`;
  const end = parseInt(endStr, 10);
  if (end - start + 1 > CHUNK_SIZE) return `bytes=${start}-${start + CHUNK_SIZE - 1}`;
  return `bytes=${start}-${end}`;
}

async function testAndFetchStream(candidatePromise, boundedRange) {
  const cand = await candidatePromise;
  const headers = { 'User-Agent': cand.ua };
  if (boundedRange) headers['Range'] = boundedRange;
  const resp = await fetchWithTimeout(cand.url, { headers, redirect: 'follow' }, 3200);
  const ctype = (resp.headers.get('content-type') || '').toLowerCase();
  if ((resp.ok || resp.status === 206) && !ctype.includes('text/html') && !ctype.includes('application/json')) {
    return resp;
  }
  throw new Error('Bad upstream status/type: ' + resp.status);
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
    const visitorData = await getVisitorData(v);

    const clients = [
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

    const defaultUa = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36';

    // Race ALL candidates in parallel so Vercel responds within ~3-4s max
    const raceTasks = [
      ...clients.map(c => testAndFetchStream(resolveInnertubeClient(v, c, visitorData), boundedRange)),
      ...PIPED_INSTANCES.slice(0, 3).map(base => testAndFetchStream(resolvePipedStream(base, v), boundedRange)),
      ...INVIDIOUS_INSTANCES.slice(0, 3).map(inv =>
        testAndFetchStream(
          Promise.resolve({ url: `${inv}/latest_version?id=${v}&itag=140&local=true`, ua: defaultUa }),
          boundedRange
        )
      )
    ];

    const workingUpstream = await Promise.any(raceTasks);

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
