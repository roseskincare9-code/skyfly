// TEMPORARY (incident of 14–15 Dec 2026): one privacy-safe log line per dashboard request, so a sign-in problem
// that stops BEFORE the sign-in code (and so before its audit records) can be located: which address and route
// category arrived, whether a session cookie came with it, whether that session was valid, the HTTP status,
// where a redirect pointed (category only), CSRF / rate-limit refusals, and requests the browser abandoned.
// Never logged: cookie or token values, IP addresses, emails, form fields, query strings, page contents.
// Remove after the incident (or keep as monitoring by the owner's decision).
const SKIP = /^\/(static|sdk|healthz|favicon\.ico|robots\.txt|api\/public|p\/|_preview|o\/|webhooks?|payments?\/webhook|telegram|mcp|backup|csp-report)(\/|$)/;

export function routeCategory(path) {
  const p = String(path || '/');
  if (p === '/') return 'home';
  if (p === '/beacon/shown') return 'PAGE SHOWN';
  if (p === '/login') return 'login';
  if (p === '/logout') return 'logout';
  if (p === '/admin/login') return 'admin-login';
  if (/^\/admin(\/|$)/.test(p)) return 'admin';
  if (/^\/(forgot-password|reset-password)(\/|$)/.test(p)) return 'password-reset';
  if (/^\/(signup|verify-email|invite|admin-invite)(\/|$)/.test(p)) return 'registration';
  const b = p.match(/^\/businesses\/\d+(\/([a-z-]+))?(\/\d+)?/);
  if (b) return b[2] ? `business:${b[2]}${b[3] ? ':item' : ''}` : 'business:dashboard';
  if (/^\/(account|welcome|billing)(\/|$)/.test(p)) return p.split('/')[1];
  return 'other';
}

const hostCategory = (host, config) => {
  if (config.dashboardHost && host === config.dashboardHost) return 'main';
  if (config.dashboardHost && host === `www.${config.dashboardHost}`) return 'www';
  if (/\.onrender\.com$/.test(host)) return 'onrender';
  return 'other-host';
};

export function deviceCategory(ua) {
  const u = String(ua || '');
  const kind = /Mobi|Android|iPhone|iPad/i.test(u) ? 'mobile' : 'desktop';
  const browser = /Edg\//.test(u) ? 'Edge' : /OPR\/|Opera/.test(u) ? 'Opera' : /SamsungBrowser/.test(u) ? 'Samsung' : /FBAN|FBAV|Instagram|WhatsApp/.test(u) ? 'in-app' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : u ? 'other' : 'none';
  // Versions only (e.g. "iOS 15.7, Safari 15"), to spot old systems and automatic link-preview fetchers.
  const ios = u.match(/(?:iPhone|iPad|CPU) OS (\d+)[_.](\d+)/); const android = u.match(/Android (\d+)/); const mac = /Macintosh/.test(u);
  const os = ios ? `iOS ${ios[1]}.${ios[2]}` : android ? `Android ${android[1]}` : mac ? 'macOS' : /Windows/.test(u) ? 'Windows' : '';
  const ver = (u.match(browser === 'Safari' ? /Version\/(\d+)/ : browser === 'Chrome' ? /(?:Chrome|CriOS)\/(\d+)/ : /$^/) || [])[1];
  const bot = /bot|crawl|spider|preview|facebookexternalhit|Slack|Telegram|Discord|Twitterbot|WhatsApp\/|curl|python|node-fetch|Go-http/i.test(u) ? ' (automatic fetcher)' : '';
  return `${kind} ${browser}${ver ? ` ${ver}` : ''}${os ? ` on ${os}` : ''}${bot}`;
}

const redirectCategory = (loc) => {
  if (!loc) return '-';
  try { const u = new URL(loc, 'https://x.invalid'); return `${u.hostname === 'x.invalid' ? '' : `${u.protocol === 'http:' ? 'http://' : ''}other-address `}${routeCategory(u.pathname)}`; } catch { return 'unreadable'; }
};

export function accessTrace(config, log = console) {
  return (req, res, next) => {
    if (SKIP.test(req.path) || req.method === 'OPTIONS') return next();
    const started = Date.now();
    const shown = req.path === '/beacon/shown' && ['home', 'login', 'admin-login'].includes(req.query.p) ? `: ${req.query.p}` : '';
    const route = routeCategory(req.path) + shown; // now: a mounted middleware later sees a shortened path
    const cookie = /(?:^|;\s*)skyfly\.sid=/.test(req.headers.cookie || '');
    let done = false;
    const line = (outcome) => {
      if (done) return; done = true;
      const s = req.session;
      const loaded = req.traceSessionLoaded;
      const session = !s ? 'not reached' : s.userId ? `signed in #${s.userId}${s.adminUserId ? ' (Super Admin verified)' : ''}${req.traceStartSid && req.sessionID !== req.traceStartSid ? ' (new sign-in)' : ''}`
        : !cookie ? 'none' : loaded ? 'not signed in (valid visitor session)' : 'cookie sent but NO valid session (expired or unknown)';
      const status = res.statusCode;
      const reason = res.locals.traceReason ?? (status === 429 ? 'rate limited' : status === 403 && res.locals.csrfRejected ? 'CSRF refused' : status >= 500 ? 'server error' : '');
      log.log(`Access trace: ${req.method} ${route} on ${hostCategory(req.hostname, config)} → ${outcome === 'aborted' ? `ABORTED by the browser after ${Date.now() - started} ms (no response sent)` : `${status} in ${Date.now() - started} ms`}`
        + ` | cookie ${cookie ? 'yes' : 'no'} | session ${session} | redirect ${redirectCategory(res.get('Location'))}${reason ? ` | ${reason}` : ''} | ${deviceCategory(req.headers['user-agent'])}`);
    };
    const slow = setTimeout(() => log.log(`Access trace: ${req.method} ${route} STILL WAITING after 15 s (no response yet) | cookie ${cookie ? 'yes' : 'no'} | ${deviceCategory(req.headers['user-agent'])}`), 15000);
    slow.unref?.();
    res.on('finish', () => { clearTimeout(slow); line('finished'); });
    res.on('close', () => { clearTimeout(slow); if (!res.writableFinished) line('aborted'); });
    next();
  };
}

// Mounted right after the session middleware: did the browser's session cookie match a stored session?
// Compares the session id only (never logged).
export function traceSessionState(req, res, next) {
  req.traceStartSid = req.sessionID;
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)skyfly\.sid=([^;]+)/);
  if (m) {
    let v = m[1]; try { v = decodeURIComponent(v); } catch { /* keep */ }
    const sid = v.startsWith('s:') ? v.slice(2, v.lastIndexOf('.') > 1 ? v.lastIndexOf('.') : undefined) : v;
    req.traceSessionLoaded = sid === req.sessionID;
  }
  next();
}

// "This page reached the browser and was displayed": a 1×1 image at the end of the home and sign-in pages,
// never cached, so the trace can tell a page that arrived from one that did not.
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
export function shownBeacon(req, res) {
  res.set('Cache-Control', 'no-store');
  res.type('gif').send(GIF);
}

// What the browser's security policy blocked (from its CSP report): the page category, the directive, and the
// kind of thing blocked (inline code, another site, …), never the address or any sample of it.
export function cspReport(req, res) {
  const items = [].concat(req.body ?? []).map((x) => x?.['csp-report'] ?? x?.body ?? x).filter((x) => x && typeof x === 'object').slice(0, 5);
  for (const r of items) {
    const blocked = String(r['blocked-uri'] ?? r.blockedURL ?? '');
    const kind = /^(inline|eval|data|blob|wasm-eval)$/.test(blocked) ? blocked : blocked.startsWith('data:') ? 'data' : !blocked ? 'unknown'
      : (() => { try { return new URL(blocked).hostname === req.hostname ? 'this site' : 'another site'; } catch { return 'unknown'; } })();
    let page = 'unknown';
    try { page = routeCategory(new URL(String(r['document-uri'] ?? r.documentURL ?? '')).pathname); } catch { /* unknown */ }
    const directive = String(r['effective-directive'] ?? r.effectiveDirective ?? r['violated-directive'] ?? '').split(' ')[0].replace(/[^a-z-]/g, '').slice(0, 40) || 'unknown';
    console.log(`Access trace: CSP VIOLATION on ${page} | directive ${directive} | blocked ${kind} | ${deviceCategory(req.headers['user-agent'])}`);
  }
  res.status(204).end();
}
