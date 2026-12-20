// Plain text an owner wrote (a confirmation message, course access instructions) as safe HTML: everything is
// escaped, line breaks are kept, and https:// addresses become links that open in a new tab.
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

export function linkifyText(text) {
  if (!text) return '';
  return String(text).split(/(https:\/\/[^\s<>"']+)/g).map((part, i) => {
    if (i % 2 === 0) return esc(part).replace(/\r?\n/g, '<br>');
    const url = part.replace(/[.,;:!?)]+$/, '');
    const tail = part.slice(url.length);
    return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>${esc(tail)}`;
  }).join('');
}
