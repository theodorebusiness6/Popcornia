// Watch Party Sync — content script. Syncs the main <video> on any page with a room.
(async () => {
  const cfg = await chrome.storage.local.get({ server: '', room: '', pw: '', enabled: false });
  if (!cfg.enabled || !cfg.server || !cfg.room) return;

  const qs = `room=${encodeURIComponent(cfg.room)}&pw=${encodeURIComponent(cfg.pw || '')}`;
  const myId = Math.random().toString(36).slice(2);
  let video = null, es = null, suppress = 0, badge = null;
  const quiet = (ms = 800) => { suppress = Date.now() + ms; };

  const post = m => {
    if (Date.now() < suppress) return;
    fetch(`${cfg.server}/send?${qs}&id=${myId}`, { method: 'POST', body: JSON.stringify(m) }).catch(() => {});
  };

  function findVideo() {
    let best = null, area = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area && v.readyState > 0) { best = v; area = a; }
    }
    return area > 10000 ? best : null;   // ignore tiny/preview videos
  }

  function setBadge(text, ok) {
    if (window.top !== window) return;
    if (!badge) {
      badge = document.createElement('div');
      badge.style.cssText = 'position:fixed;top:8px;right:8px;z-index:2147483647;padding:4px 8px;font:12px system-ui;color:#fff;border-radius:6px;opacity:.85;pointer-events:none';
      document.documentElement.appendChild(badge);
    }
    badge.textContent = text;
    badge.style.background = ok ? '#2a7' : '#a72';
  }

  function attach(v) {
    video = v;
    v.addEventListener('play', () => post({ type: 'play', time: v.currentTime }));
    v.addEventListener('pause', () => post({ type: 'pause', time: v.currentTime }));
    v.addEventListener('seeked', () => post({ type: 'seek', time: v.currentTime }));
    fetch(`${cfg.server}/send?${qs}&id=${myId}`, { method: 'POST', body: JSON.stringify({ type: 'sync-req' }) }).catch(() => {});
    setBadge('Watch Party: συνδεδεμένο (' + cfg.room + ')', true);
  }

  function seek(t, th = 0.5) { if (Math.abs(video.currentTime - t) > th) { quiet(); video.currentTime = t; } }
  function play(p) { quiet(); p ? video.play().catch(() => setBadge('Πάτα Play χειροκίνητα', false)) : video.pause(); }

  const norm = u => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u; } };
  function offerOpen(url) {
    if (window.top !== window || !/^https?:\/\//i.test(url) || norm(url) === norm(location.href)) return;
    const old = document.getElementById('wp-offer'); if (old) old.remove();
    const b = document.createElement('div');
    b.id = 'wp-offer';
    b.style.cssText = 'position:fixed;top:40px;right:8px;z-index:2147483647;max-width:320px;padding:10px 12px;font:13px system-ui;background:#181b22;color:#fff;border-radius:8px;box-shadow:0 2px 12px #0008';
    const t = document.createElement('div'); t.textContent = 'Κάποιος στο δωμάτιο άνοιξε:'; t.style.marginBottom = '4px';
    const l = document.createElement('div'); l.textContent = url; l.style.cssText = 'color:#8b91a1;word-break:break-all;font-size:11px;margin-bottom:8px';
    const go = document.createElement('button'); go.textContent = 'Άνοιγμα'; go.style.cssText = 'margin-right:6px;padding:4px 10px;cursor:pointer';
    const no = document.createElement('button'); no.textContent = 'Αγνόηση'; no.style.cssText = 'padding:4px 10px;cursor:pointer';
    go.onclick = () => { location.href = url; };
    no.onclick = () => b.remove();
    b.append(t, l, go, no);
    document.documentElement.appendChild(b);
  }

  function onMessage(m) {
    if (m.type === 'load' && m.url) offerOpen(m.url);
    if (m.type === 'state' && m.url) offerOpen(m.url);
    if (!video) return;
    if (m.type === 'state') { seek(m.time, 1.0); if (m.playing === video.paused) play(m.playing); }
    else if (m.type === 'play') { seek(m.time); play(true); }
    else if (m.type === 'pause') { play(false); seek(m.time); }
    else if (m.type === 'seek') seek(m.time);
  }

  es = new EventSource(`${cfg.server}/events?${qs}&id=${myId}`);
  es.onmessage = e => onMessage(JSON.parse(e.data));
  es.onerror = () => setBadge(es.readyState === EventSource.CLOSED ? 'Watch Party: λάθος κωδικός;' : 'Watch Party: χωρίς σύνδεση', false);

  // Drift correction: every 6s re-fetch the reference time from the server.
  setInterval(() => {
    if (video) fetch(`${cfg.server}/send?${qs}&id=${myId}`, { method: 'POST', body: JSON.stringify({ type: 'sync-req' }) }).catch(() => {});
  }, 6000);

  // The video often appears later (after login/ads/navigation) — keep looking.
  setInterval(() => {
    const v = findVideo();
    if (v && v !== video) attach(v);
  }, 1500);
})();
