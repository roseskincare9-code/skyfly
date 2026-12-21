// Adds the Skyfly SDK and this page's pixel settings to published hosted pages.
// Only validated pixel IDs and event names are written; nothing the owner types
// is inserted as code. Previews are left untouched (no tracking, no test data).
import { browserConfig } from '../services/pixels.js';

function safeJson(value) {
  // Prevents "</script>" or HTML comments inside the JSON from ending the script tag.
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// Training (digital) pages served at <Skyfly address>/p/<slug>/ get a canonical address (and og:url) when the page has
// none, so search engines index one address for the page. Pages on a custom domain and all other pages are untouched.
async function seoTags(pool, config, html, page, lp) {
  if (!page?.id || !page.slug || /<link[^>]+rel=["']?canonical/i.test(html)) return '';
  if (!lp?.digital || lp.custom_domain) return '';
  const url = `${config.publicBaseUrl}/p/${encodeURIComponent(page.slug)}/`.replace(/"/g, '');
  return `<link rel="canonical" href="${url}">${/<meta[^>]+property=["']og:url/i.test(html) ? '' : `<meta property="og:url" content="${url}">`}`;
}

export async function injectSkyfly(pool, config, html, { page, preview, filePath, load = null }) {
  if (preview || !config.publicBaseUrl) return html;
  const tracking = load ? await load.caches.tracking.get(page.id, () => browserConfig(pool, page, config)) : await browserConfig(pool, page, config);
  const { rows: [lp] } = page?.id ? await pool.query('SELECT digital, custom_domain FROM landing_pages WHERE id = $1', [page.id]) : { rows: [] };
  const seo = await seoTags(pool, config, html, page, lp);
  // digital: a training page (its ViewContent names the course once the page's catalog has loaded).
  const snippet = seo + `<script data-skyfly-config>window.__SKYFLY__=${safeJson({ ...tracking, api: config.publicBaseUrl, file: filePath, ...(lp?.digital ? { digital: true } : {}) })};</script>`
    + `<script src="${config.publicBaseUrl}/sdk/skyfly.js" defer></script>`;
  const head = html.match(/<\/head\s*>/i);
  if (head) return html.slice(0, head.index) + snippet + html.slice(head.index);
  const body = html.match(/<body[^>]*>/i);
  if (body) return html.slice(0, body.index + body[0].length) + snippet + html.slice(body.index + body[0].length);
  return snippet + html;
}
