// One professional layout for every email Skyfly itself sends (verification, password reset, security
// notices, welcome, subscription and payment notices). Plain inline styles and tables, so it renders in Gmail,
// Outlook and phone mail apps; a small media query tightens the spacing on phones. No remote images or
// tracking pixels. Every value is escaped here; callers pass plain text.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// { preview, greeting, paragraphs: [text], details: [[label, value]], button: { label, url }, after: [text], footer }
//   → { html, text }. `preview` is the line mail apps show next to the subject (hidden in the email itself).
export function skyflyEmail({ preview = '', greeting, paragraphs = [], details = [], button = null, after = [], footer = 'You received this email because of your Skyfly account.' }) {
  const p = (t) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1f2937">${esc(t)}</p>`;
  const rows = details.filter((d) => d && d[1] != null && d[1] !== '');
  const table = rows.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 18px;border:1px solid #eef0f6;border-radius:8px;border-collapse:separate">
${rows.map(([k, v], i) => `<tr><td class="sk-k" style="padding:9px 12px;font-size:13px;color:#6b7280;${i ? 'border-top:1px solid #eef0f6;' : ''}width:40%">${esc(k)}</td><td style="padding:9px 12px;font-size:14px;color:#111827;font-weight:600;${i ? 'border-top:1px solid #eef0f6;' : ''}word-break:break-word">${esc(v)}</td></tr>`).join('\n')}
</table>` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">
<style>@media only screen and (max-width:600px){.sk-pad{padding-left:18px!important;padding-right:18px!important}.sk-outer{padding:12px 6px!important}.sk-btn a{display:block!important;text-align:center!important}.sk-k{width:45%!important}}</style></head>
<body style="margin:0;padding:0;background:#f3f5fb">
${preview ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(preview)}</div>` : ''}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="sk-outer" style="background:#f3f5fb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<tr><td class="sk-pad" style="padding:22px 28px;border-bottom:1px solid #eef0f6"><span style="font-size:20px;font-weight:700;color:#4f46e5">Skyfly</span><span style="font-size:12px;color:#6b7280"> &nbsp;by ScaleForge Business Hub</span></td></tr>
<tr><td class="sk-pad" style="padding:26px 28px 8px">
${greeting ? p(greeting) : ''}${paragraphs.map(p).join('')}
${table}
${button ? `<table role="presentation" cellpadding="0" cellspacing="0" class="sk-btn" style="margin:6px 0 18px"><tr><td style="border-radius:8px;background:#4f46e5"><a href="${esc(button.url)}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${esc(button.label)}</a></td></tr></table>
<p style="margin:0 0 14px;font-size:12px;line-height:1.5;color:#6b7280">If the button does not work, copy this address into your browser:<br><span style="word-break:break-all">${esc(button.url)}</span></p>` : ''}
${after.map(p).join('')}
</td></tr>
<tr><td class="sk-pad" style="padding:16px 28px 22px;border-top:1px solid #eef0f6;font-size:12px;line-height:1.5;color:#6b7280">${esc(footer)}<br>Skyfly · getskyfly.com</td></tr>
</table></td></tr></table></body></html>`;
  const text = [greeting, ...paragraphs, ...(rows.length ? [rows.map(([k, v]) => `${k}: ${v}`).join('\n')] : []),
    ...(button ? [`${button.label}: ${button.url}`] : []), ...after, '--', footer, 'Skyfly · getskyfly.com']
    .filter(Boolean).join('\n\n');
  return { html, text };
}
