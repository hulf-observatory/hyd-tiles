// hyd-tiles: serves map tiles from PMTiles files kept on Source Cooperative (releases from
// 2026-12-31 on, /c/ addresses) or in GitHub Releases (earlier releases, /r/ addresses).
//
// Browsers cannot read GitHub Release files directly (no CORS header), so this
// Worker sits in between: it reads only the bytes a tile needs, caches the tile
// at Cloudflare's edge and returns it with CORS. Nothing is stored here; the
// Releases stay the single home of the data.
//
//   GET /                                        this text
//   GET /r/<release>/<file>.pmtiles              302 → the file on GitHub (download)
//   GET /r/<release>/<file>.json                 TileJSON for that file
//   GET /r/<release>/<file>/{z}/{x}/{y}.<ext>    one tile (ext: pbf, webp, png, jpg, avif)
//
//   GET /c/<product>/<release>/<file>...         the same three, for a file on Source Cooperative:
//                                                <COOP_BASE>/<product>/<release>/raster/<file>.pmtiles
//
// <release> is the Release tag (e.g. 2026-10-15), <file> the asset name without
// ".pmtiles". Only files of the configured GitHub repo and Source Cooperative account are reachable.

import { PMTiles, SharedPromiseCache, TileType } from 'pmtiles';

// Header + directory cache shared across requests in this isolate.
const pmCache = new SharedPromiseCache(100, true);
const openFiles = new Map(); // url -> PMTiles | Mosaic

// A GitHub read that has not answered by then is abandoned. Without a limit, one stalled
// header fetch sat in the shared cache and every later request for that file hung with it.
const FETCH_TIMEOUT_MS = 15000;

// Range reads that bypass Cloudflare's fetch cache. With the default fetch, a range that
// overlaps bytes already fetched for the header (e.g. a small tile stored just after it)
// could stall for 40 s inside the cache layer; tiles are cached separately via caches.default.
class RangeSource {
  constructor(url) { this.url = url; }
  getKey() { return this.url; }
  async getBytes(offset, length, signal, etag) {
    const headers = { Range: `bytes=${offset}-${offset + length - 1}` };
    if (etag) headers['If-Match'] = etag;
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const r = await fetch(this.url, { headers, redirect: 'follow', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (r.status === 416) throw new Error('416: ' + this.url);
    if (r.status === 412) throw new Error('etag mismatch: ' + this.url);
    if (r.status === 404) throw new Error('404 not found: ' + this.url);
    if (r.status === 200) {
      // the server ignored the range; only acceptable for a small whole file
      const len = Number(r.headers.get('Content-Length') || 0);
      if (len > length * 4) { r.body?.cancel(); throw new Error('server ignored Range: ' + this.url); }
    } else if (r.status !== 206) throw new Error(`${r.status}: ${this.url}`);
    const data = await r.arrayBuffer();
    return { data: data.byteLength > length ? data.slice(0, length) : data,
      etag: r.headers.get('ETag') || undefined, cacheControl: r.headers.get('Cache-Control') || undefined, expires: r.headers.get('Expires') || undefined };
  }
}

// A layer over GitHub's 2 GB asset limit is uploaded as <id>.mosaic.json plus
// <id>-part0000.pmtiles, … (made by pmtiles_mosaic's partition-basic). The mosaic
// lists each part with the zoom range and bounds it covers; a tile is looked up in
// the first part whose range contains it. Same URLs as a single file.
class Mosaic {
  constructor(url) {
    this.url = url;
    this.ready = null;
  }
  async load() {
    if (!this.ready) {
      this.ready = (async () => {
        const res = await fetch(this.url);
        if (res.status === 404) throw new Error('404 mosaic not found');
        const m = await res.json();
        if (m.version !== 1) throw new Error('unsupported mosaic version');
        this.hdr = m.header;
        this.meta = m.metadata || {};
        this.parts = Object.entries(m.slices).map(([key, s]) => ({
          pm: new PMTiles(new RangeSource(new URL(key, this.url).href), pmCache),
          h: s.header,
        }));
      })();
    }
    return this.ready;
  }
  async getHeader() {
    await this.load();
    const h = this.hdr;
    return {
      tileType: h.tile_type, minZoom: h.min_zoom, maxZoom: h.max_zoom,
      minLon: h.min_lon_e7 / 1e7, minLat: h.min_lat_e7 / 1e7, maxLon: h.max_lon_e7 / 1e7, maxLat: h.max_lat_e7 / 1e7,
      centerLon: h.center_lon_e7 / 1e7, centerLat: h.center_lat_e7 / 1e7, centerZoom: h.center_zoom,
    };
  }
  async getMetadata() {
    await this.load();
    return this.meta;
  }
  async getZxy(z, x, y) {
    await this.load();
    // tile bounds in e7 degrees
    const n = 2 ** z;
    const lon = (i) => (i / n) * 360 - 180;
    const lat = (j) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * j) / n))) * 180) / Math.PI;
    const w = Math.round(lon(x) * 1e7), e = Math.round(lon(x + 1) * 1e7);
    const nn = Math.round(lat(y) * 1e7), s = Math.round(lat(y + 1) * 1e7);
    for (const p of this.parts) {
      const h = p.h;
      if (z < h.min_zoom || z > h.max_zoom) continue;
      if (s > h.max_lat_e7 || e > h.max_lon_e7 || nn < h.min_lat_e7 || w < h.min_lon_e7) continue;
      try {
        return await p.pm.getZxy(z, x, y);
      } catch (err) {
        pmCache.invalidate(p.pm.source); // don't keep a failed header fetch of this part
        throw err;
      }
    }
    return undefined;
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, ETag',
};

const MIME = {
  [TileType.Mvt]: 'application/vnd.mapbox-vector-tile',
  [TileType.Png]: 'image/png',
  [TileType.Jpeg]: 'image/jpeg',
  [TileType.Webp]: 'image/webp',
  [TileType.Avif]: 'image/avif',
};
const EXT = {
  [TileType.Mvt]: ['pbf', 'mvt'],
  [TileType.Png]: ['png'],
  [TileType.Jpeg]: ['jpg', 'jpeg'],
  [TileType.Webp]: ['webp'],
  [TileType.Avif]: ['avif'],
};

const NAME = /^[A-Za-z0-9._-]+$/;

function text(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS, ...extra } });
}

// A release is kept as its tag for GitHub ("2026-10-07") or as "c:<product>:<tag>" for Source Cooperative.
function assetUrl(env, release, file) {
  if (release.startsWith('c:')) {
    const [, product, tag] = release.split(':');
    return `${env.COOP_BASE}/${product}/${tag}/raster/${file}.pmtiles`;
  }
  return `https://github.com/${env.GITHUB_REPO}/releases/download/${release}/${file}.pmtiles`;
}

// The address path that leads to a release: /r/<tag> or /c/<product>/<tag>.
function pathPrefix(release) {
  return release.startsWith('c:') ? '/c/' + release.split(':').slice(1).join('/') : '/r/' + release;
}

// Open <id>.pmtiles, or fall back to <id>.mosaic.json when the single file is absent.
async function open(url) {
  let p = openFiles.get(url);
  if (p) return p;
  const single = new PMTiles(new RangeSource(url), pmCache);
  try {
    await single.getHeader();
    p = single;
  } catch (e) {
    // The shared cache keeps rejected header fetches too; drop them so a file that
    // appears later (e.g. a release published after a probe) is found on retry.
    pmCache.invalidate(single.source);
    if (!/404|not found/i.test(String(e?.message || e))) throw e;
    p = new Mosaic(url.replace(/\.pmtiles$/, '.mosaic.json'));
    try {
      await p.getHeader(); // throws 404 if neither exists
    } catch (e2) {
      throw e2;
    }
  }
  openFiles.set(url, p);
  return p;
}

// Drop everything cached for a file after a failed read. The shared cache keeps rejected
// promises (header and directories), which would otherwise fail every later request for
// the file in this isolate. Keys start with the file's URL (mosaic parts with its stem).
function forget(url) {
  openFiles.delete(url);
  const stem = url.replace(/\.pmtiles$/, '');
  for (const k of [...pmCache.cache.keys()]) if (k.startsWith(stem)) pmCache.cache.delete(k);
}

// One retry with a clean cache for anything but a missing file: GitHub's release
// downloads occasionally stall or fail once and then answer normally.
async function withRetry(env, release, file, fn) {
  try {
    return await fn();
  } catch (e) {
    if (/404|not found/i.test(String(e?.message || e))) throw e;
    forget(assetUrl(env, release, file));
    return await fn();
  }
}

async function tileJSON(env, release, file, origin) {
  const p = await open(assetUrl(env, release, file));
  const [h, meta] = await Promise.all([p.getHeader(), p.getMetadata()]);
  const ext = EXT[h.tileType]?.[0] ?? 'bin';
  return {
    tilejson: '3.0.0',
    name: meta.name ?? file,
    description: meta.description,
    attribution: meta.attribution,
    version: meta.version,
    scheme: 'xyz',
    tiles: [`${origin}${pathPrefix(release)}/${file}/{z}/{x}/{y}.${ext}`],
    vector_layers: meta.vector_layers,
    minzoom: h.minZoom,
    maxzoom: h.maxZoom,
    bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat],
    center: [h.centerLon, h.centerLat, h.centerZoom],
  };
}

async function tile(env, release, file, z, x, y, ext) {
  const p = await open(assetUrl(env, release, file));
  const h = await p.getHeader();
  if (!EXT[h.tileType]?.includes(ext)) return text('wrong tile extension for this file', 404);
  if (z < h.minZoom || z > h.maxZoom) return new Response(null, { status: 204, headers: CORS });
  const r = await p.getZxy(z, x, y); // decompressed by the library
  if (!r) return new Response(null, { status: 204, headers: CORS });
  return new Response(r.data, {
    headers: {
      'Content-Type': MIME[h.tileType],
      'Cache-Control': 'public, max-age=86400, s-maxage=2592000', // releases never change
      ...CORS,
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') return text('method not allowed', 405);

    const url = new URL(request.url);
    const parts = url.pathname.split('/').filter(Boolean);

    if (parts.length === 0) {
      return text(
        `hyd-tiles: map tiles from PMTiles files in github.com/${env.GITHUB_REPO} releases\n\n` +
          `  /r/<release>/<file>.pmtiles          download (redirect to GitHub)\n` +
          `  /r/<release>/<file>.json             TileJSON\n` +
          `  /r/<release>/<file>/{z}/{x}/{y}.ext  tile\n\n` +
          `  /c/<product>/<release>/...           the same, for files on Source Cooperative\n`,
      );
    }
    let release;
    if (parts[0] === 'r' && parts.length >= 3) {
      if (!NAME.test(parts[1])) return text('bad release name', 400);
      release = parts[1];
      parts.splice(0, 2);
    } else if (parts[0] === 'c' && parts.length >= 4) {
      if (!NAME.test(parts[1]) || !NAME.test(parts[2])) return text('bad release name', 400);
      release = `c:${parts[1]}:${parts[2]}`;
      parts.splice(0, 3);
    } else return text('not found', 404);
    // parts is now [<file>.pmtiles] | [<file>.json] | [<file>, z, x, y.ext]

    // Whole file: hand over to GitHub. A layer split into a mosaic has no single file,
    // so send those to the release page, which lists the parts.
    if (parts.length === 1 && parts[0].endsWith('.pmtiles')) {
      const file = parts[0].slice(0, -'.pmtiles'.length);
      if (!NAME.test(file)) return text('bad file name', 400);
      const head = await fetch(assetUrl(env, release, file), { method: 'HEAD', redirect: 'follow' });
      if (head.ok) return Response.redirect(assetUrl(env, release, file), 302);
      if (release.startsWith('c:')) return text('no such release or file', 404);
      return Response.redirect(`https://github.com/${env.GITHUB_REPO}/releases/tag/${release}`, 302);
    }

    try {
      // TileJSON
      if (parts.length === 1 && parts[0].endsWith('.json')) {
        const file = parts[0].slice(0, -'.json'.length);
        if (!NAME.test(file)) return text('bad file name', 400);
        const body = JSON.stringify(await withRetry(env, release, file, () => tileJSON(env, release, file, url.origin)));
        return new Response(body, {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ...CORS },
        });
      }

      // Tile
      if (parts.length === 4) {
        const file = parts[0];
        const z = Number(parts[1]);
        const x = Number(parts[2]);
        const m = /^(\d+)\.([a-z0-9]+)$/.exec(parts[3]);
        if (!NAME.test(file) || !Number.isInteger(z) || !Number.isInteger(x) || !m) return text('bad tile path', 400);
        const y = Number(m[1]);

        // Edge cache: a tile of a published release never changes. The key ignores any
        // query string (so ?v=… variants can't multiply misses) and the ETag lets browsers
        // revalidate with a 304 instead of a second full download.
        const etag = `"${release}/${file}/${z}/${x}/${y}.${m[2]}"`;
        if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag, ...CORS } });
        const cache = caches.default;
        const key = new Request(url.origin + url.pathname, { method: 'GET' });
        const cached = await cache.match(key);
        if (cached) return cached;

        const res = await withRetry(env, release, file, () => tile(env, release, file, z, x, y, m[2]));
        if (res.status === 200) {
          res.headers.set('ETag', etag);
          if (request.method === 'GET') ctx.waitUntil(cache.put(key, res.clone()));
        }
        return res;
      }
    } catch (e) {
      // pmtiles throws on 404 from GitHub (missing release/file) and on non-PMTiles bytes.
      const msg = String(e?.message || e);
      if (/404|not found/i.test(msg)) return text('no such release or file', 404);
      // (match the library's own message only: upstream errors carry the .pmtiles URL)
      if (/wrong magic number/i.test(msg)) return text('not a PMTiles file', 415);
      return text('upstream error: ' + msg, 502);
    }

    return text('not found', 404);
  },
};
