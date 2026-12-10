'use strict';
// Finds playable (non-DRM) video sources inside web pages, and relays them when the
// browser cannot fetch them directly (hotlink protection, IP-bound links, missing CORS).
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');

const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';   // tests only
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_HTML = 3 * 1024 * 1024;
const MAX_PLAYLIST = 4 * 1024 * 1024;

/* ---------- SSRF protection: never talk to private / internal addresses ---------- */
function isPrivateIp(ip) {
  const l = String(ip).toLowerCase();
  if (l.startsWith('::ffff:')) {
    const v4 = l.slice(7);
    return net.isIPv4(v4) ? isPrivateIp(v4) : true;
  }
  if (net.isIPv4(l)) {
    const [a, b] = l.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (net.isIPv6(l)) {
    return l === '::' || l === '::1' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('ff');
  }
  return true;
}
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const list = Array.isArray(address) ? address.map(a => a.address) : [address];
    if (!ALLOW_PRIVATE && list.some(isPrivateIp)) return cb(Object.assign(new Error('blocked'), { code: 'EBLOCKED' }));
    cb(null, address, family);
  });
}
function checkUrl(u) {
  const x = new URL(u);
  if (x.protocol !== 'http:' && x.protocol !== 'https:') throw Object.assign(new Error('blocked'), { code: 'EBLOCKED' });
  const h = x.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!ALLOW_PRIVATE) {
    if (net.isIP(h) && isPrivateIp(h)) throw Object.assign(new Error('blocked'), { code: 'EBLOCKED' });
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local'))
      throw Object.assign(new Error('blocked'), { code: 'EBLOCKED' });
  }
  return x;
}

/* ---------- upstream request with manual, re-validated redirects ---------- */
function openUpstream(urlStr, { headers = {}, method = 'GET' } = {}, cb) {
  let redirects = 0, done = false;
  const finish = (err, res, finalUrl) => { if (done) return; done = true; cb(err, res, finalUrl); };
  const go = u => {
    let x;
    try { x = checkUrl(u); } catch (e) { return finish(e); }
    const lib = x.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: x.protocol, hostname: x.hostname.replace(/^\[|\]$/g, ''), port: x.port || undefined,
      path: x.pathname + x.search, method, lookup: safeLookup, timeout: 15000,
      headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.8,el;q=0.6', 'Accept-Encoding': 'identity', ...headers }
    }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (++redirects > 5) return finish(new Error('too many redirects'));
        let next;
        try { next = new URL(res.headers.location, x).href; } catch (e) { return finish(e); }
        return go(next);
      }
      finish(null, res, x.href);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => finish(e));
    req.end();
  };
  go(urlStr);
}

function bodyStream(res) {
  const enc = (res.headers['content-encoding'] || '').toLowerCase();
  if (enc === 'gzip') return res.pipe(zlib.createGunzip());
  if (enc === 'br') return res.pipe(zlib.createBrotliDecompress());
  if (enc === 'deflate') return res.pipe(zlib.createInflate());
  return res;
}
const isMediaType = (ct, url) =>
  /^(video|audio)\//.test(ct) || /mpegurl/.test(ct) ||
  (/octet-stream/.test(ct) && /\.(mp4|webm|m3u8)(\?|#|$)/i.test(url));

function fetchPage(url, headers) {
  return new Promise((resolve, reject) => {
    openUpstream(url, { headers }, (err, res, final) => {
      if (err) return reject(err);
      const ct = String(res.headers['content-type'] || '').toLowerCase();
      if (isMediaType(ct, final)) { res.destroy(); return resolve({ media: true, final, ct }); }
      if (res.statusCode >= 400) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = []; let n = 0, ended = false;
      const stream = bodyStream(res);
      const end = () => { if (!ended) { ended = true; resolve({ html: Buffer.concat(chunks).toString('utf8'), final }); } };
      stream.on('data', c => { chunks.push(c); n += c.length; if (n > MAX_HTML) { res.destroy(); end(); } });
      stream.on('end', end);
      stream.on('error', e => ended ? 0 : (ended = true, reject(e)));
      res.on('error', e => ended ? 0 : (ended = true, reject(e)));
    });
  });
}

/* ---------- finding video URLs in HTML ---------- */
const decodeEntities = s => s.replace(/&amp;/g, '&').replace(/&#x2F;/gi, '/').replace(/&#47;/g, '/');
function extract(html, baseUrl) {
  const found = new Map();
  const add = (raw, score) => {
    try {
      const abs = new URL(decodeEntities(raw.trim()), baseUrl).href;
      if (!/^https?:/i.test(abs)) return;
      const path = new URL(abs).pathname.toLowerCase();
      if (!/\.(mp4|m4v|webm|m3u8)$/.test(path)) return;          // only formats a browser can play (DASH/DRM are skipped)
      if (/(thumb|sprite|preview|trailer|teaser|sample|ads?[-_/]|banner)/.test(abs.toLowerCase())) score -= 40;
      if (path.endsWith('.m3u8')) score -= 5;
      if (!found.has(abs) || found.get(abs) < score) found.set(abs, score);
    } catch {}
  };
  const flat = html.replace(/\\u002f/gi, '/').replace(/\\\//g, '/');
  for (const m of flat.matchAll(/<meta[^>]+(?:property|name)=["'](?:og:video(?::secure_url|:url)?|twitter:player:stream)["'][^>]*?content=["']([^"']+)["']/gi)) add(m[1], 95);
  for (const m of flat.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]*?(?:property|name)=["'](?:og:video(?::secure_url|:url)?|twitter:player:stream)["']/gi)) add(m[1], 95);
  for (const m of flat.matchAll(/<(?:video|source)\b[^>]*?\bsrc=["']([^"']+)["']/gi)) add(m[1], 100);
  for (const m of flat.matchAll(/["'](?:file|src|source|contentUrl|video_url|videoUrl|hls|mp4|url)["']\s*:\s*["']([^"']+)["']/gi)) add(m[1], 80);
  for (const m of flat.matchAll(/https?:\/\/[^"'\s<>\\)]+?\.(?:mp4|m4v|webm|m3u8)(?:\?[^"'\s<>\\)]*)?/gi)) add(m[0], 60);
  for (const m of flat.matchAll(/["'(]((?:\.{0,2}\/)?[\w%~@.\/-]+?\.(?:mp4|m4v|webm|m3u8)(?:\?[^"'\s<>\\)]*)?)["')]/gi)) add(m[1], 50);   // relative paths
  return [...found.entries()].sort((a, b) => b[1] - a[1])
    .map(([url]) => ({ url, kind: /\.m3u8$/i.test(new URL(url).pathname) ? 'hls' : 'file' }));
}

async function resolvePage(pageUrl) {
  const r = await fetchPage(pageUrl, {});
  if (r.media) return { title: '', sources: [{ url: r.final, kind: /m3u8|mpegurl/i.test(r.final + r.ct) ? 'hls' : 'file', ref: '' }] };
  const title = ((/<title[^>]*>([^<]{1,200})<\/title>/i.exec(r.html) || [])[1] || '').trim();
  let sources = extract(r.html, r.final).map(s => ({ ...s, ref: r.final }));
  if (!sources.length) {                                   // many sites put the player in an <iframe>
    const frames = [];
    for (const m of r.html.matchAll(/<iframe\b[^>]*?\bsrc=["']([^"']+)["']/gi)) {
      try { const f = new URL(decodeEntities(m[1]), r.final).href; if (/^https?:/i.test(f) && !frames.includes(f)) frames.push(f); } catch {}
    }
    for (const f of frames.slice(0, 4)) {
      try {
        const fr = await fetchPage(f, { Referer: r.final });
        if (fr.media) { sources.push({ url: fr.final, kind: /m3u8|mpegurl/i.test(fr.final + fr.ct) ? 'hls' : 'file', ref: r.final }); break; }
        sources = extract(fr.html, fr.final).map(s => ({ ...s, ref: fr.final }));
        if (sources.length) break;
      } catch {}
    }
  }
  return { title, sources: sources.slice(0, 6) };
}

/* ---------- HTTP handlers (authorization is done by the caller) ---------- */
const hits = new Map();
function rateLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 40;
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };

async function handleResolve(req, res, u) {
  if (rateLimited(req)) return json(res, 429, { error: 'rate-limit' });
  const target = u.searchParams.get('url') || '';
  try { checkUrl(target); } catch { return json(res, 400, { error: 'blocked' }); }
  try {
    const out = await resolvePage(target);
    json(res, 200, out);
  } catch (e) {
    json(res, 200, { sources: [], error: e && e.code === 'EBLOCKED' ? 'blocked' : 'fetch-failed' });
  }
}

function rewritePlaylist(text, base, mk) {
  return text.split(/\r?\n/).map(line => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (m, uri) => {
        if (/^data:/i.test(uri)) return m;
        try { return `URI="${mk(new URL(uri, base).href)}"`; } catch { return m; }
      });
    }
    try { return mk(new URL(t, base).href); } catch { return line; }
  }).join('\n');
}

function handleProxy(req, res, u) {
  const target = u.searchParams.get('url') || '';
  let ref = u.searchParams.get('ref') || '';
  try { checkUrl(target); } catch { return json(res, 400, { error: 'blocked' }); }
  try { if (!ref) ref = new URL(target).origin + '/'; new URL(ref); } catch { ref = ''; }
  const headers = { Referer: ref };
  try { headers.Origin = new URL(ref).origin; } catch {}
  if (req.headers.range) headers.Range = req.headers.range;

  openUpstream(target, { headers }, (err, up, finalUrl) => {
    if (err) return json(res, err.code === 'EBLOCKED' ? 400 : 502, { error: err.code === 'EBLOCKED' ? 'blocked' : 'upstream-failed' });
    const ct = String(up.headers['content-type'] || '');
    const isPlaylist = /mpegurl/i.test(ct) || /\.m3u8(\?|#|$)/i.test(finalUrl);
    if (isPlaylist && up.statusCode < 400) {
      const chunks = []; let n = 0;
      const s = bodyStream(up);
      s.on('data', c => { n += c.length; if (n > MAX_PLAYLIST) up.destroy(); else chunks.push(c); });
      s.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'upstream-failed' }); else res.destroy(); });
      s.on('end', () => {
        const base = `/proxy?room=${encodeURIComponent(u.searchParams.get('room') || '')}&pw=${encodeURIComponent(u.searchParams.get('pw') || '')}` +
          (u.searchParams.get('ref') ? `&ref=${encodeURIComponent(u.searchParams.get('ref'))}` : '');
        const mk = abs => `${base}&url=${encodeURIComponent(abs)}`;
        const body = rewritePlaylist(Buffer.concat(chunks).toString('utf8'), finalUrl, mk);
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
        res.end(body);
      });
      return;
    }
    const out = { 'Cache-Control': 'private, max-age=600' };
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) if (up.headers[h]) out[h] = up.headers[h];
    out['Access-Control-Expose-Headers'] = 'Content-Range, Content-Length, Accept-Ranges';
    res.writeHead(up.statusCode, out);
    up.pipe(res);
    up.on('error', () => res.destroy());
    res.on('close', () => up.destroy());
  });
}

module.exports = { handleResolve, handleProxy, extract, rewritePlaylist, isPrivateIp };
