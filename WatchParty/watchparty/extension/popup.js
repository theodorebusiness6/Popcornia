const $ = id => document.getElementById(id);
chrome.storage.local.get({ server: 'http://localhost:3000', room: '', pw: '', enabled: false }, v => {
  $('server').value = v.server; $('room').value = v.room; $('pw').value = v.pw; $('enabled').checked = v.enabled;
});
$('share').onclick = () => {
  const server = $('server').value.trim().replace(/\/$/, ''), room = $('room').value.trim();
  if (!server || !room) { $('s').textContent = 'Συμπλήρωσε server και δωμάτιο'; return; }
  chrome.tabs.query({ active: true, currentWindow: true }, t => {
    const url = t[0] && t[0].url;
    if (!url || !/^https?:/i.test(url)) { $('s').textContent = 'Μη έγκυρη σελίδα'; return; }
    fetch(`${server}/send?room=${encodeURIComponent(room)}&pw=${encodeURIComponent($('pw').value)}&id=popup`, { method: 'POST', body: JSON.stringify({ type: 'load', url }) })
      .then(r => { $('s').textContent = r.ok ? 'Στάλθηκε στους άλλους' : 'Λάθος κωδικός δωματίου'; })
      .catch(() => { $('s').textContent = 'Αποτυχία σύνδεσης με τον server'; });
  });
};
$('save').onclick = () => {
  const v = { server: $('server').value.trim().replace(/\/$/, ''), room: $('room').value.trim(), pw: $('pw').value, enabled: $('enabled').checked };
  chrome.storage.local.set(v, () => {
    $('s').textContent = 'Αποθηκεύτηκε';
    chrome.tabs.query({ active: true, currentWindow: true }, t => t[0] && chrome.tabs.reload(t[0].id));
  });
};
