// Sign-in and registration pages (served from Skyfly: the pages allow no inline scripts).
// 1. "Show" / "Hide" buttons next to password fields: <button type="button" data-toggle-password="field-id">.
// 2. <input type="hidden" data-detect-timezone>: filled with the browser's time zone (e.g. "Europe/London"),
//    so a new business starts in its owner's own time zone. Optional: the server checks the name.
document.addEventListener('click', function (e) {
  var btn = e.target.closest('[data-toggle-password]');
  if (!btn) return;
  var field = document.getElementById(btn.getAttribute('data-toggle-password'));
  if (!field) return;
  var show = field.type === 'password';
  field.type = show ? 'text' : 'password';
  btn.textContent = show ? 'Hide' : 'Show';
  btn.setAttribute('aria-pressed', show ? 'true' : 'false');
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
});
document.addEventListener('DOMContentLoaded', function () {
  var tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (err) { tz = ''; }
  document.querySelectorAll('input[data-detect-timezone]').forEach(function (el) { if (!el.value) el.value = tz; });
});
