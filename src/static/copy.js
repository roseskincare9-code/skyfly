// "Copy" buttons: <button data-copy="element-id">. Served from Skyfly (the dashboard allows no inline scripts).
// Copies an input's value or any element's text; where the browser refuses the clipboard, copies through a
// temporary text box (older phones) and, failing that, selects the text so it can be copied by hand.
document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-copy]');
  if (!btn) return;
  var el = document.getElementById(btn.getAttribute('data-copy'));
  if (!el) return;
  var value = (el.value !== undefined ? el.value : el.textContent).trim();
  var label = btn.getAttribute('data-label') || btn.textContent;
  btn.setAttribute('data-label', label);
  var done = function () { btn.textContent = 'Copied ✓'; setTimeout(function () { btn.textContent = label; }, 2000); };
  var fallback = function () {
    var t = document.createElement('textarea');
    t.value = value; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
    document.body.appendChild(t); t.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(t);
    if (ok) return done();
    if (el.select) { el.select(); return; }
    var r = document.createRange(); r.selectNodeContents(el);
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(value).then(done, fallback);
  else fallback();
});
