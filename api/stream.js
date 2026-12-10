let cachedClientId = null;
let clientIdFetchedAt = 0;

async function getSoundCloudClientId(forceRefresh = false) {
  if (!forceRefresh && cachedClientId && Date.now() - clientIdFetchedAt < 3600 * 1000) {
    return cachedClientId;
  }

  const res = await fetch('https://soundcloud.com', {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  });
  const html = await res.text();
  const scriptUrls = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g)].map(m => m[0]);

  for (let i = scriptUrls.length - 1; i >= Math.max(0, scriptUrls.length - 8); i--) {
    try {
      const jsText = await fetch(scriptUrls[i]).then(r => r.text());
      const match = jsText.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{32})"/);
      if (match && match[1]) {
        cachedClientId = match[1];
        clientIdFetchedAt = Date.now();
        return cachedClientId;
      }
    } catch (_) {}
  }

  throw new Error('Gagal mengambil client_id SoundCloud');
}

async function searchSoundCloud(query, limit = 30, offset = 0, retry = true) {
  const clientId = await getSoundCloudClientId(!retry);
  const url = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(query)}&client_id=${clientId}&limit=45&offset=${offset}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' }
  });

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
}

async function searchSaavn(query, limit = 20, page = 1) {
  const endpoints = [
    `https://saavn.sumit.co/api/search/songs?query=${encodeURIComponent(query)}&limit=${limit}&page=${page}`,
    `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(query)}&limit=${limit}&page=${page}`
  ];

  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 4500);
      const res = await fetch(ep, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) continue;

      const json = await res.json();
      const list = json?.data?.results || [];
      if (!list.length) continue;

      return list
        .map(item => {
          const imgs = item.image || [];
          const dls = item.downloadUrl || [];
          const bestImg = imgs[imgs.length - 1]?.url || imgs[imgs.length - 1]?.link || '';
          const bestDl = dls[dls.length - 1]?.url || dls[dls.length - 1]?.link || '';
          const artist = (item.artists?.primary || []).map(a => a.name).join(', ') || item.primaryArtists || 'Unknown';
          const title = (item.name || item.title || 'Untitled').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
          return bestDl
            ? {
                id: 'svn_' + item.id,
                title,
                artist,
                cover: bestImg,
                duration: Number(item.duration || 0),
                url: bestDl,
                source: 'HQ-MP4'
              }
            : null;
        })
        .filter(Boolean);
    } catch (_) {}
  }
  return [];
}

function deduplicateTracks(tracks) {
  const seen = new Set();
  return tracks.filter(t => {
    const key = `${t.title.toLowerCase().replace(/[^a-z0-9]/g, '')}_${t.artist.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12)}`;
    if (seen.has(key)) return false;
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

  const { q, sc, page = '1' } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const offset = (pageNum - 1) * 30;

  try {
    if (sc) {
      if (!sc.startsWith('https://api-v2.soundcloud.com/')) {
        return res.status(400).json({ error: 'Invalid stream endpoint' });
      }

      let clientId = await getSoundCloudClientId(false);
      let streamRes = await fetch(`${sc}?client_id=${clientId}`, {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });

      if (streamRes.status === 401 || streamRes.status === 403) {
        clientId = await getSoundCloudClientId(true);
        streamRes = await fetch(`${sc}?client_id=${clientId}`, {
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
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

    if (q) {
      const [scTracks, svnTracks] = await Promise.all([
        searchSoundCloud(q, 30, offset).catch(() => []),
        searchSaavn(q, 20, pageNum).catch(() => [])
      ]);

      const merged = deduplicateTracks([...scTracks, ...svnTracks]);
      return res.status(200).json({ items: merged });
    }

    return res.status(400).json({ error: 'Missing query parameter q or sc' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal server error' });
  }
}
