let cachedClientId = null;
let clientIdFetchedAt = 0;

const PIPED_NODES = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz',
  'https://piped-api.lunar.icu'
];

const INVIDIOUS_NODES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yewtu.be',
  'https://iv.datura.network'
];

async function fetchWithTimeout(url, options = {}, timeoutMs = 4200) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function getSoundCloudClientId(forceRefresh = false) {
  if (!forceRefresh && cachedClientId && Date.now() - clientIdFetchedAt < 3600 * 1000) {
    return cachedClientId;
  }

  const res = await fetchWithTimeout('https://soundcloud.com', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  }, 4500);
  const html = await res.text();
  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g)].map(m => m[0]);

  for (let i = scriptUrls.length - 1; i >= Math.max(0, scriptUrls.length - 7); i--) {
    try {
      const jsText = await fetchWithTimeout(scriptUrls[i], {}, 3500).then(r => r.text());
      const match = jsText.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{32})"/);
      if (match && match[1]) {
        cachedClientId = match[1];
        clientIdFetchedAt = Date.now();
        return cachedClientId;
      }
    } catch (_) {}
  }

  throw new Error('SoundCloud client_id unavailable');
}

async function searchPiped(query) {
  const attempts = PIPED_NODES.slice(0, 3).map(async (node) => {
    const res = await fetchWithTimeout(
      `${node}/search?q=${encodeURIComponent(query)}&filter=music_songs`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      3800
    );
    if (!res.ok) throw new Error('Node failed');
    const data = await res.json();
    const items = data?.items || [];
    if (!items.length) throw new Error('Empty');

    return items
      .filter(it => it.type === 'stream' && it.url && (it.duration || 0) >= 35 && (it.duration || 0) <= 900)
      .map(it => {
        const vid = it.url.split('v=')[1]?.split('&')[0] || it.url.replace('/watch?v=', '');
        return {
          id: 'yt_' + vid,
          vid,
          title: it.title || 'Untitled',
          artist: (it.uploaderName || 'Artist').replace(/\s*-\s*Topic$/i, ''),
          cover: it.thumbnail || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          duration: Number(it.duration || 0),
          url: `/api/stream?vid=${encodeURIComponent(vid)}`,
          source: 'YT-HQ'
        };
      });
  });

  try {
    return await Promise.any(attempts);
  } catch (_) {
    return [];
  }
}

async function searchInvidious(query) {
  const attempts = INVIDIOUS_NODES.slice(0, 3).map(async (node) => {
    const res = await fetchWithTimeout(
      `${node}/api/v1/search?q=${encodeURIComponent(query)}&type=video`,
      { headers: { 'User-Agent': 'Mozilla/5.0' } },
      3800
    );
    if (!res.ok) throw new Error('Node failed');
    const items = await res.json();
    if (!Array.isArray(items) || !items.length) throw new Error('Empty');

    return items
      .filter(it => it.videoId && (it.lengthSeconds || 0) >= 35 && (it.lengthSeconds || 0) <= 900)
      .map(it => ({
        id: 'yt_' + it.videoId,
        vid: it.videoId,
        title: it.title || 'Untitled',
        artist: (it.author || 'Artist').replace(/\s*-\s*Topic$/i, ''),
        cover: `https://i.ytimg.com/vi/${it.videoId}/hqdefault.jpg`,
        duration: Number(it.lengthSeconds || 0),
        url: `/api/stream?vid=${encodeURIComponent(it.videoId)}`,
        source: 'YT-HQ'
      }));
  });

  try {
    return await Promise.any(attempts);
  } catch (_) {
    return [];
  }
}

async function searchSoundCloud(query, limit = 20, offset = 0, retry = true) {
  try {
    const clientId = await getSoundCloudClientId(!retry);
    const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=32&offset=${offset}`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 3800);

    if ((res.status === 401 || res.status === 403) && retry) {
      return searchSoundCloud(query, limit, offset, false);
    }
    if (!res.ok) return [];

    const data = await res.json();
    const collection = data?.collection || [];

    return collection
      .map(t => {
        if (!t || !t.streamable || t.policy === 'SNIP') return null;
        if ((t.duration || 0) < 35000) return null;

        const transcodings = t.media?.transcodings || [];
        const prog = transcodings.find(tr => tr.format?.protocol === 'progressive');
        if (!prog || !prog.url) return null;

        const cover = (t.artwork_url || t.user?.avatar_url || '').replace('-large', '-t500x500');
        return {
          id: 'sc_' + t.id,
          title: t.title || 'Untitled',
          artist: t.user?.username || 'SoundCloud',
          cover,
          duration: Math.round((t.duration || 0) / 1000),
          url: `/api/stream?sc=${encodeURIComponent(prog.url)}`,
          source: 'SC-320'
        };
      })
      .filter(Boolean)
      .slice(0, limit);
  } catch (_) {
    return [];
  }
}

async function resolveYouTubeAudioStream(vid) {
  const pipedPromises = PIPED_NODES.map(async (node) => {
    const res = await fetchWithTimeout(`${node}/streams/${encodeURIComponent(vid)}`, {}, 4200);
    if (!res.ok) throw new Error('Piped stream error');
    const data = await res.json();
    const audios = (data?.audioStreams || [])
      .filter(a => a.url && (a.mimeType?.includes('mp4') || a.mimeType?.includes('webm')))
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    if (!audios.length) throw new Error('No audio stream');
    return audios[0].url;
  });

  const invPromises = INVIDIOUS_NODES.map(async (node) => {
    const res = await fetchWithTimeout(`${node}/api/v1/videos/${encodeURIComponent(vid)}`, {}, 4200);
    if (!res.ok) throw new Error('Invidious stream error');
    const data = await res.json();
    const audios = (data?.adaptiveFormats || [])
      .filter(f => f.url && f.type?.startsWith('audio/'))
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
    if (!audios.length) throw new Error('No adaptive audio');
    return audios[0].url;
  });

  return Promise.any([...pipedPromises, ...invPromises]);
}

function deduplicateTracks(tracks) {
  const seen = new Set();
  return tracks.filter(t => {
    const key = t.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const { q, vid, sc, resolve, page = '1' } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const offset = (pageNum - 1) * 20;

  try {
    if (vid) {
      const streamUrl = await resolveYouTubeAudioStream(vid);
      return res.redirect(302, streamUrl);
    }

    if (sc) {
      if (!sc.startsWith('https://api-v2.soundcloud.com/')) {
        return res.status(400).json({ error: 'Invalid stream endpoint' });
      }

      let clientId = await getSoundCloudClientId(false);
      let streamRes = await fetchWithTimeout(`${sc}?client_id=${clientId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      }, 4000);

      if (streamRes.status === 401 || streamRes.status === 403) {
        clientId = await getSoundCloudClientId(true);
        streamRes = await fetchWithTimeout(`${sc}?client_id=${clientId}`, {
          headers: { 'User-Agent': 'Mozilla/5.0' }
        }, 4000);
      }

      if (!streamRes.ok) {
        return res.status(502).json({ error: 'Stream node unavailable' });
      }

      const streamData = await streamRes.json();
      if (!streamData?.url) {
        return res.status(502).json({ error: 'Empty stream URL' });
      }

      return res.redirect(302, streamData.url);
    }

    if (resolve) {
      const ytTracks = await searchPiped(resolve);
      if (ytTracks.length && ytTracks[0].vid) {
        const streamUrl = await resolveYouTubeAudioStream(ytTracks[0].vid);
        return res.status(200).json({ url: streamUrl });
      }
      const scTracks = await searchSoundCloud(resolve, 2, 0);
      if (scTracks.length) {
        return res.status(200).json({ url: scTracks[0].url });
      }
      return res.status(404).json({ error: 'No fallback stream found' });
    }

    if (q) {
      const [pipedRes, scRes] = await Promise.all([
        searchPiped(q),
        searchSoundCloud(q, 20, offset)
      ]);

      let ytList = pipedRes;
      if (!ytList.length) {
        ytList = await searchInvidious(q);
      }

      const merged = deduplicateTracks([...ytList, ...scRes]);
      return res.status(200).json({ items: merged });
    }

    return res.status(400).json({ error: 'Missing query parameter' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
}
