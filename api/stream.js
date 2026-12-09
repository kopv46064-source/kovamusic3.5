// api/stream.js — Fast YouTube Search (?q=), Audio Proxy (?v=), & Direct Proxy Resolver (?resolve=)
const streamCache = new Map(); // videoId -> { url, ua, expiresAt }
const searchCache = new Map(); // query -> { items, expiresAt }

const INVIDIOUS_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://iv.datura.network',
  'https://invidious.private.coffee',
  'https://yt.artemislena.eu',
  'https://invidious.fdn.fr'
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

function parseDurationToSeconds(txt) {
  if (!txt) return 0;
  const parts = String(txt).trim().split(':').map(Number);
  if (parts.some(isNaN)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function extractVideoRenderers(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (obj.videoRenderer && obj.videoRenderer.videoId) {
    const vr = obj.videoRenderer;
    const vid = vr.videoId;
    const title =
      vr.title?.runs?.map(r => r.text).join('') ||
      vr.title?.simpleText ||
      'Untitled';
    const author =
      vr.ownerText?.runs?.map(r => r.text).join('') ||
      vr.longBylineText?.runs?.map(r => r.text).join('') ||
      'YouTube Audio';
    const durText = vr.lengthText?.simpleText || '';
    const duration = parseDurationToSeconds(durText);
    if (/^[a-zA-Z0-9_-]{11}$/.test(vid) && (!duration || (duration >= 35 && duration <= 1800))) {
      out.push({
        videoId: vid,
        title,
        author: author.replace(' - Topic', ''),
        duration,
        thumbnail: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`
      });
    }
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) extractVideoRenderers(item, out);
  } else {
    for (const key of Object.keys(obj)) {
      extractVideoRenderers(obj[key], out);
    }
  }
  return out;
}

async function searchYouTubeDirect(query, limit = 18) {
  const cacheKey = query.toLowerCase().trim();
  const hit = searchCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.items.slice(0, limit);

  try {
    const res = await fetchWithTimeout(
      'https://www.youtube.com/youtubei/v1/search?prettyPrint=false',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36',
          'X-YouTube-Client-Name': '1',
          'X-YouTube-Client-Version': '2.20260201.00.00',
          'Origin': 'https://www.youtube.com'
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: '2.20260201.00.00',
              hl: 'id',
              gl: 'ID'
            }
          },
          query
        })
      },
      3400
    );
    if (res.ok) {
      const json = await res.json();
      const raw = extractVideoRenderers(json, []);
      const seen = new Set();
      const dedup = raw.filter(it => {
        if (seen.has(it.videoId)) return false;
        seen.add(it.videoId);
        return true;
      });
      if (dedup.length > 0) {
        searchCache.set(cacheKey, { items: dedup, expiresAt: Date.now() + 10 * 60 * 1000 });
        return dedup.slice(0, limit);
      }
    }
  } catch (_) {}

  const htmlRes = await fetchWithTimeout(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=id&gl=ID`,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
      }
    },
    3600
  );
  if (!htmlRes.ok) throw new Error('YT HTML ' + htmlRes.status);
  const html = await htmlRes.text();
  const match = html.match(/var ytInitialData = (\{.+?\});<\/script>/);
  if (!match) throw new Error('No ytInitialData');
  const parsed = JSON.parse(match[1]);
  const raw = extractVideoRenderers(parsed, []);
  const seen = new Set();
  const dedup = raw.filter(it => {
    if (seen.has(it.videoId)) return false;
    seen.add(it.videoId);
    return true;
  });
  if (dedup.length > 0) {
    searchCache.set(cacheKey, { items: dedup, expiresAt: Date.now() + 10 * 60 * 1000 });
  }
  return dedup.slice(0, limit);
}

async function getVisitorData(videoId) {
  try {
    const res = await fetchWithTimeout(`https://www.youtube.com/embed/${videoId}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8'
      }
    }, 1800);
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
    2600
  );

  if (!res.ok) throw new Error('IT HTTP ' + res.status);
  const data = await res.json();
  const formats = data?.streamingData?.adaptiveFormats || [];
  const audioFormats = formats.filter(f => f.url && f.mimeType && f.mimeType.startsWith('audio/'));
  const best =
    audioFormats.filter(f => f.mimeType.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    audioFormats.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];

  if (!best?.url) throw new Error('No direct IT url');
  return { url: best.url, ua: client.userAgent, directBrowserOk: false };
}

async function resolveInvidiousJson(base, videoId) {
  const res = await fetchWithTimeout(`${base}/api/v1/videos/${videoId}`, {}, 2500);
  if (!res.ok) throw new Error('Inv HTTP ' + res.status);
  const data = await res.json();
  const af = (data.adaptiveFormats || []).filter(f => f.type && f.type.startsWith('audio/'));
  if (!af.length) throw new Error('No inv formats');
  const best = af.filter(f => f.type.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || af[0];
  return {
    url: `${base}/latest_version?id=${videoId}&itag=${best.itag || 140}&local=true`,
    ua: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/133.0 Mobile Safari/537.36',
    directBrowserOk: true
  };
}

async function resolvePipedStream(base, videoId) {
  const res = await fetchWithTimeout(`${base}/streams/${videoId}`, {}, 2500);
  if (!res.ok) throw new Error('Piped HTTP ' + res.status);
  const data = await res.json();
  const streams = (data.audioStreams || []).filter(s => s.url);
  const best =
    streams.filter(s => s.mimeType?.includes('mp4')).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    streams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
  if (!best?.url) throw new Error('Empty Piped');
  return {
    url: best.url,
    ua: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/133.0 Mobile Safari/537.36',
    directBrowserOk: true
  };
}

function buildUpstreamRange(clientRange) {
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
  const resp = await fetchWithTimeout(cand.url, { headers, redirect: 'follow' }, 2800);
  const ctype = (resp.headers.get('content-type') || '').toLowerCase();
  if ((resp.ok || resp.status === 206) && !ctype.includes('text/html') && !ctype.includes('application/json')) {
    streamCache.set(videoId, { url: cand.url, ua: cand.ua, expiresAt: Date.now() + 25 * 60 * 1000 });
    return { resp, cand };
  }
  throw new Error('Bad upstream: ' + resp.status);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const { q, v, resolve } = req.query;

  // Route 1: Fast YouTube Search (?q=...)
  if (q && String(q).trim()) {
    try {
      const items = await searchYouTubeDirect(String(q).trim(), 18);
      res.setHeader('Cache-Control', 'public, max-age=300');
      return res.status(200).json({ items });
    } catch (err) {
      return res.status(200).json({ items: [], error: String(err?.message || err) });
    }
  }

  // Route 2: Resolve Direct Browser-Playable Proxy Audio URL (?resolve=VIDEO_ID)
  if (resolve && /^[a-zA-Z0-9_-]{11}$/.test(resolve)) {
    try {
      const tasks = [
        ...INVIDIOUS_INSTANCES.map(inv => testAndFetchStream(resolve, resolveInvidiousJson(inv, resolve), 'bytes=0-32767')),
        ...PIPED_INSTANCES.map(base => testAndFetchStream(resolve, resolvePipedStream(base, resolve), 'bytes=0-32767'))
      ];
      const { cand } = await Promise.any(tasks);
      return res.status(200).json({ url: cand.url });
    } catch (_) {
      return res.status(200).json({ url: null });
    }
  }

  // Route 3: Audio Stream Proxy (?v=...) for Background <audio> & Offline Download
  if (!v || !/^[a-zA-Z0-9_-]{11}$/.test(v)) {
    return res.status(400).json({ error: 'Invalid videoId or query' });
  }

  try {
    const boundedRange = buildUpstreamRange(req.headers.range);
    let workingUpstream = null;

    const cached = streamCache.get(v);
    if (cached && cached.expiresAt > Date.now()) {
      try {
        const hit = await testAndFetchStream(v, Promise.resolve(cached), boundedRange);
        workingUpstream = hit.resp;
      } catch (_) {
        streamCache.delete(v);
      }
    }

    if (!workingUpstream) {
      const visitorData = await getVisitorData(v);
      const clients = [
        {
          clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER',
          clientVersion: '2.0',
          headerId: '85',
          userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 7.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/6.0 TV Safari/537.36',
          bodyExtra: {},
          thirdParty: { embedUrl: 'https://www.youtube.com/' }
        },
        {
          clientName: 'WEB_EMBEDDED_PLAYER',
          clientVersion: '1.20250201.00.00',
          headerId: '56',
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36',
          bodyExtra: {},
          thirdParty: { embedUrl: 'https://www.youtube.com/' }
        },
        {
          clientName: 'ANDROID_VR',
          clientVersion: '1.60.19',
          headerId: '28',
          userAgent: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
          bodyExtra: { deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L' }
        },
        {
          clientName: 'IOS',
          clientVersion: '20.03.2',
          headerId: '5',
          userAgent: 'com.google.ios.youtube/20.03.2 (iPhone16,2; U; CPU iOS 18_2_0 like Mac OS X;)',
          bodyExtra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.2.0.22C152' }
        }
      ];

      const raceTasks = [
        ...INVIDIOUS_INSTANCES.slice(0, 4).map(inv => testAndFetchStream(v, resolveInvidiousJson(inv, v), boundedRange)),
        ...PIPED_INSTANCES.slice(0, 4).map(base => testAndFetchStream(v, resolvePipedStream(base, v), boundedRange)),
        ...clients.map(c => testAndFetchStream(v, resolveInnertubeClient(v, c, visitorData), boundedRange))
      ];

      const winner = await Promise.any(raceTasks);
      workingUpstream = winner.resp;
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
