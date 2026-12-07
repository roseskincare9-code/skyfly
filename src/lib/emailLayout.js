// One professional layout for every email Skyfly itself sends (verification, password reset, security
// notices, onboarding). Plain inline styles and tables, so it renders in Gmail, Outlook and phone mail apps;
// no remote images or tracking pixels. Every value is escaped here; callers pass plain text.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// { greeting, paragraphs: [text], button: { label, url }, after: [text], footer } → { html, text }
export function skyflyEmail({ greeting, paragraphs = [], button = null, after = [], footer = 'You received this email because of your Skyfly account.' }) {
  const p = (t) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.55;color:#1f2937">${esc(t)}</p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f3f5fb">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5fb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<tr><td style="padding:22px 28px;border-bottom:1px solid #eef0f6"><span style="font-size:20px;font-weight:700;color:#4f46e5">Skyfly</span><span style="font-size:12px;color:#6b7280"> &nbsp;by ScaleForge Business Hub</span></td></tr>
<tr><td style="padding:26px 28px 8px">
${greeting ? p(greeting) : ''}${paragraphs.map(p).join('')}
${button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 18px"><tr><td style="border-radius:8px;background:#4f46e5"><a href="${esc(button.url)}" style="display:inline-block;padding:12px 22px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${esc(button.label)}</a></td></tr></table>
<p style="margin:0 0 14px;font-size:12px;line-height:1.5;color:#6b7280">If the button does not work, copy this address into your browser:<br><span style="word-break:break-all">${esc(button.url)}</span></p>` : ''}
${after.map(p).join('')}
</td></tr>
<tr><td style="padding:16px 28px 22px;border-top:1px solid #eef0f6;font-size:12px;line-height:1.5;color:#6b7280">${esc(footer)}<br>Skyfly · getskyfly.com</td></tr>
</table></td></tr></table></body></html>`;
  const text = [greeting, ...paragraphs, ...(button ? [`${button.label}: ${button.url}`] : []), ...after, '--', footer, 'Skyfly · getskyfly.com']
    .filter(Boolean).join('\n\n');
  return { html, text };
}
