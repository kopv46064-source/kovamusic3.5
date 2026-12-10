let cachedClientId = null;
let clientIdFetchedAt = 0;

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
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
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
    }
  }, 4800);
  const html = await res.text();
  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g)].map(m => m[0]);

  for (let i = scriptUrls.length - 1; i >= Math.max(0, scriptUrls.length - 12); i--) {
    try {
      const jsText = await fetchWithTimeout(scriptUrls[i], {}, 3800).then(r => r.text());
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

async function searchSoundCloud(query, accessKey, limit = 28, offset = 0, retry = true) {
  try {
    const clientId = await getSoundCloudClientId(!retry);
    const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=45&offset=${offset}`;
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, 4500);

    if ((res.status === 401 || res.status === 403) && retry) {
      return searchSoundCloud(query, accessKey, limit, offset, false);
    }
    if (!res.ok) return [];

    const data = await res.json();
    const collection = data?.collection || [];

    return collection
      .map(t => {
        if (!t || !t.streamable || t.policy === 'SNIP') return null;
        if ((t.duration || 0) < 35000) return null;

        const transcodings = t.media?.transcodings || [];
        const prog = transcodings.find(tr => tr.format?.protocol === 'progressive' && tr.url);
        const hls = transcodings.find(tr => tr.format?.protocol === 'hls' && tr.url);
        const chosen = prog || hls;
        if (!chosen) return null;

        const isHls = !prog && Boolean(hls);
        const cover = (t.artwork_url || t.user?.avatar_url || '').replace('-large', '-t500x500');

        return {
          id: 'sc_' + t.id,
          title: t.title || 'Untitled',
          artist: t.user?.username || 'SoundCloud',
          cover,
          duration: Math.round((t.duration || 0) / 1000),
          url: `/api/stream?sc=${encodeURIComponent(chosen.url)}&key=${encodeURIComponent(accessKey)}`,
          isHls,
          source: isHls ? 'SC-HLS' : 'SC-MP3'
        };
      })
      .filter(Boolean)
      .slice(0, limit);
  } catch (_) {
    return [];
  }
}

async function searchSaavn(query, limit = 20, page = 1) {
  const endpoints = [
    `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(query)}&limit=${limit}&page=${page}`,
    `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(query)}&limit=${limit}&page=${page}`,
    `https://saavn.dev/api/search/songs?query=${encodeURIComponent(query)}&limit=${limit}&page=${page}`
  ];

  const attempts = endpoints.map(async (ep) => {
    const res = await fetchWithTimeout(ep, {}, 4000);
    if (!res.ok) throw new Error('Saavn mirror failed');
    const json = await res.json();
    const list = json?.data?.results || [];
    if (!list.length) throw new Error('Empty Saavn');

    return list
      .map(item => {
        const imgs = item.image || [];
        const dls = item.downloadUrl || [];
        const bestImg = imgs[imgs.length - 1]?.url || imgs[imgs.length - 1]?.link || '';
        const bestDl = dls[dls.length - 1]?.url || dls[dls.length - 1]?.link || '';
        const artist = (item.artists?.primary || []).map(a => a.name).join(', ') || item.primaryArtists || 'Artist';
        const title = (item.name || item.title || 'Untitled').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
        return bestDl
          ? {
              id: 'svn_' + item.id,
              title,
              artist,
              cover: bestImg,
              duration: Number(item.duration || 0),
              url: bestDl,
              isHls: false,
              source: 'HQ-AAC'
            }
          : null;
      })
      .filter(Boolean);
  });

  try {
    return await Promise.any(attempts);
  } catch (_) {
    return [];
  }
}

async function searchAudius(query, limit = 14) {
  try {
    const res = await fetchWithTimeout(
      `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(query)}&limit=${limit}&app_name=KovMusic`,
      {},
      3800
    );
    if (!res.ok) return [];
    const json = await res.json();
    return (json?.data || []).map(t => ({
      id: 'aud_' + t.id,
      title: t.title || 'Untitled',
      artist: t.user?.name || 'Audius',
      cover: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '',
      duration: Number(t.duration || 0),
      url: `https://discoveryprovider.audius.co/v1/tracks/${t.id}/stream?app_name=KovMusic`,
      isHls: false,
      source: 'AUD-320'
    }));
  } catch (_) {
    return [];
  }
}

function rankAndMergeTracks(query, scTracks, svnTracks, audTracks) {
  const qWords = query.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
  const all = [...scTracks, ...svnTracks, ...audTracks];
  const seen = new Set();

  const unique = all.filter(t => {
    const key = `${t.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 22)}_${t.source}`;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return unique.sort((a, b) => {
    const aText = `${a.title} ${a.artist}`.toLowerCase();
    const bText = `${b.title} ${b.artist}`.toLowerCase();
    let scoreA = a.source === 'SC-MP3' ? 2 : 1;
    let scoreB = b.source === 'SC-MP3' ? 2 : 1;
    for (const w of qWords) {
      if (aText.includes(w)) scoreA += 3;
      if (bText.includes(w)) scoreB += 3;
    }
    return scoreB - scoreA;
  });
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-kov-key');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // PIN pribadi khusus Kov (bisa diubah di Vercel Environment Variables -> KOV_ACCESS_KEY)
  const expectedKey = process.env.KOV_ACCESS_KEY || 'kova2026';
  const providedKey = String(req.headers['x-kov-key'] || req.query.key || '').trim();

  if (!providedKey || providedKey !== expectedKey) {
    return res.status(401).json({ error: 'ACCESS DENIED // KOVATHEGREAT ONLY' });
  }

  const { q, sc, page = '1', auth } = req.query;

  if (auth === '1') {
    return res.status(200).json({ ok: true, owner: 'KovaTheGreat' });
  }

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const offset = (pageNum - 1) * 28;

  try {
    if (sc) {
      if (!sc.startsWith('https://api-v2.soundcloud.com/')) {
        return res.status(400).json({ error: 'Invalid stream endpoint' });
      }

      let clientId = await getSoundCloudClientId(false);
      let streamRes = await fetchWithTimeout(`${sc}?client_id=${clientId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      }, 4200);

      if (streamRes.status === 401 || streamRes.status === 403) {
        clientId = await getSoundCloudClientId(true);
        streamRes = await fetchWithTimeout(`${sc}?client_id=${clientId}`, {
          headers: { 'User-Agent': 'Mozilla/5.0' }
        }, 4200);
      }

      if (!streamRes.ok) {
        return res.status(502).json({ error: 'SoundCloud stream unavailable' });
      }

      const streamData = await streamRes.json();
      if (!streamData?.url) {
        return res.status(502).json({ error: 'Empty stream URL' });
      }

      return res.redirect(302, streamData.url);
    }

    if (q) {
      const [scTracks, svnTracks, audTracks] = await Promise.all([
        searchSoundCloud(q, providedKey, 28, offset),
        searchSaavn(q, 18, pageNum),
        pageNum === 1 ? searchAudius(q, 12) : Promise.resolve([])
      ]);

      const merged = rankAndMergeTracks(q, scTracks, svnTracks, audTracks);
      return res.status(200).json({ items: merged });
    }

    return res.status(400).json({ error: 'Missing query parameter' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
}
