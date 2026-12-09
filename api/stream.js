export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const { q, v } = req.query;

  try {
    // 1. PENCARIAN LAGU YOUTUBE (TANPA API KEY)
    if (q) {
      const searchRes = await fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: '2.20250101.00.00',
              hl: 'id',
              gl: 'ID'
            }
          },
          query: `${q} audio`
        })
      });

      const data = await searchRes.json();
      const contents =
        data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];

      const items = [];
      for (const section of contents) {
        const list = section?.itemSectionRenderer?.contents || [];
        for (const entry of list) {
          const vid = entry?.videoRenderer;
          if (!vid || !vid.videoId) continue;
          const title = (vid.title?.runs || []).map(r => r.text).join('') || 'Untitled';
          const author = (vid.ownerText?.runs || []).map(r => r.text).join('') || 'YouTube';
          const thumbs = vid.thumbnail?.thumbnails || [];
          const thumbnail = thumbs[thumbs.length - 1]?.url || '';
          items.push({
            videoId: vid.videoId,
            title,
            author,
            thumbnail
          });
          if (items.length >= 12) break;
        }
        if (items.length >= 12) break;
      }

      return res.status(200).json({ items });
    }

    // 2. STREAM AUDIO LANGSUNG DENGAN RANGE SUPPORT (BACKGROUND READY)
    if (v) {
      const clients = [
        {
          clientName: 'IOS',
          clientVersion: '19.45.4',
          deviceMake: 'Apple',
          deviceModel: 'iPhone16,2',
          osName: 'iOS',
          osVersion: '18.1.0.22B83',
          ua: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X)'
        },
        {
          clientName: 'ANDROID',
          clientVersion: '19.44.38',
          androidSdkVersion: 34,
          osName: 'Android',
          osVersion: '14',
          ua: 'com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip'
        }
      ];

      let bestFormat = null;
      let usedUa = clients[0].ua;

      for (const c of clients) {
        const playerRes = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': c.ua
          },
          body: JSON.stringify({
            context: {
              client: {
                clientName: c.clientName,
                clientVersion: c.clientVersion,
                deviceMake: c.deviceMake,
                deviceModel: c.deviceModel,
                androidSdkVersion: c.androidSdkVersion,
                osName: c.osName,
                osVersion: c.osVersion,
                hl: 'id',
                gl: 'ID'
              }
            },
            videoId: v,
            contentCheckOk: true,
            racyCheckOk: true
          })
        });

        const playerData = await playerRes.json();
        const formats = playerData?.streamingData?.adaptiveFormats || [];
        const audioFormats = formats
          .filter(f => f.url && f.mimeType && f.mimeType.startsWith('audio/'))
          .sort((a, b) => {
            const aMp4 = a.mimeType.includes('audio/mp4') ? 1 : 0;
            const bMp4 = b.mimeType.includes('audio/mp4') ? 1 : 0;
            if (aMp4 !== bMp4) return bMp4 - aMp4;
            return (b.bitrate || 0) - (a.bitrate || 0);
          });

        if (audioFormats.length > 0) {
          bestFormat = audioFormats[0];
          usedUa = c.ua;
          break;
        }
      }

      if (!bestFormat || !bestFormat.url) {
        return res.status(502).json({ error: 'Stream unavailable on this node' });
      }

      const upstreamHeaders = {
        'User-Agent': usedUa,
        'Referer': 'https://www.youtube.com/'
      };
      if (req.headers.range) {
        upstreamHeaders['Range'] = req.headers.range;
      }

      const audioUpstream = await fetch(bestFormat.url, { headers: upstreamHeaders });
      if (!audioUpstream.ok && audioUpstream.status !== 206) {
        return res.status(502).json({ error: 'Upstream rejected stream' });
      }

      res.status(audioUpstream.status);
      const copyHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];
      for (const h of copyHeaders) {
        const val = audioUpstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (!audioUpstream.headers.get('accept-ranges')) {
        res.setHeader('Accept-Ranges', 'bytes');
      }

      const reader = audioUpstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      return res.end();
    }

    return res.status(400).json({ error: 'Missing query parameter q or v' });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Internal stream error' });
  }
}
