// Cloudy's video ideas: turns a business's analysed videos into ready-to-edit advertising concepts. Made by
// Skyfly's own rules from the analysis (strongest moments, scenes) and the business's own profile and products;
// no AI and no outside service (the optional AI features stay off unless the owner switches them on later).
// Every idea is a plan the owner edits before anything is rendered; nothing is invented about the product:
// the text comes from what the business entered (offer, prices, products, delivery areas) or is left generic.
import { LIMITS } from './render.js';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const r1 = (n) => Math.round(n * 10) / 10;

// The moments of one analysed video, best first, each at most `max` seconds long.
function rankedMoments(video, max = 4) {
  const a = video.video_analysis ?? {};
  const dur = Number(a.duration ?? video.duration_ms / 1000 ?? 0) || 0;
  let list = (a.moments ?? []).map((m) => ({ ...m, end: Math.min(m.end, m.start + max) }));
  if (!list.length && dur > 0.6) list = [{ start: 0, end: Math.min(dur, max), score: 0, reasons: [] }];
  return list.filter((m) => m.end - m.start >= 0.6 && m.end <= dur + 0.01).sort((x, y) => y.score - x.score || x.start - y.start);
}

// Text from the business's own data. products: [{ name, price }], profile: ad_profiles row.
export function ideaText({ businessName, profile = {}, products = [], currency = 'NGN' }) {
  const p = products.find((x) => x.name) ?? null;
  const price = p?.price ? `${currency === 'NGN' ? '₦' : `${currency} `}${Number(p.price).toLocaleString('en-NG')}` : null;
  const offer = clip(profile.offer, 60);
  const product = clip(p?.name, 40);
  const where = clip(String(profile.locations ?? '').split(/[,;\n]/)[0], 30);
  return {
    headline: clip(offer || product || businessName, LIMITS.headlineChars),
    product: product || null,
    price: price ? (product ? clip(`${product} · ${price}`, LIMITS.captionChars) : price) : null,
    delivery: where ? clip(`Delivery in ${where}`, LIMITS.captionChars) : null,
    brand: clip(businessName, LIMITS.captionChars),
    cta: /lead|book|appoint|consult/i.test(String(profile.goals ?? '')) ? 'Book now' : 'Order now',
  };
}

// Up to three concepts from the analysed videos (newest first). assets: { logoId, endCardId, brandColor }.
export function videoIdeas({ videos, text, assets = {} }) {
  const usable = videos.filter((v) => rankedMoments(v).length);
  if (!usable.length) return [];
  const base = {
    brand_color: /^#[0-9a-fA-F]{6}$/.test(assets.brandColor ?? '') ? assets.brandColor : '#111111',
    ...(assets.logoId ? { logo_creative_id: String(assets.logoId) } : {}),
    keep_original_audio: true, original_volume: 1,
  };
  const endCard = assets.endCardId ? { image_creative_id: String(assets.endCardId), seconds: 2 } : null;
  const captionsFor = (clips, lines) => {
    const out = []; let t = 0;
    clips.forEach((c, i) => {
      const len = c.end - c.start; const line = lines[i % Math.max(1, lines.length)];
      if (line) out.push({ text: line, start: r1(t + 0.2), end: r1(t + len - 0.1) });
      t += len;
    });
    return out.filter((c) => c.end - c.start >= 0.5);
  };
  const lines = [text.price, text.delivery, text.brand].filter(Boolean);
  const ideas = [];
  const all = usable.flatMap((v) => rankedMoments(v).map((m) => ({ ...m, creative_id: String(v.id) })));
  all.sort((x, y) => y.score - x.score);

  // 1. Hook first: the strongest moment opens the ad, then the next best ones (about 12 s).
  {
    const clips = []; let total = 0;
    for (const m of all) { if (total >= 12 || clips.length >= 4) break; const len = Math.min(m.end - m.start, 12 - total); if (len < 0.6) continue; clips.push({ creative_id: m.creative_id, start: r1(m.start), end: r1(m.start + len) }); total += len; }
    const length = clips.reduce((s, c) => s + c.end - c.start, 0) + (endCard?.seconds ?? 0);
    ideas.push({
      title: clip(`Hook first: ${text.headline}`, 120),
      notes: 'Opens on the strongest moment Skyfly found (movement, clear sound, good light), then the next best ones. Made by Skyfly\'s rules, not AI: check the text before rendering.',
      spec: { ...base, formats: ['9x16', '4x5'], clips, headline: { text: text.headline, start: 0, end: r1(Math.min(3, length)) },
        captions: captionsFor(clips, lines), cta: { text: text.cta, start: r1(Math.max(0, length - 3)) }, ...(endCard ? { end_card: endCard } : {}) },
    });
  }
  // 2. Six-second bumper: the single best moment, headline and call to action only (square and vertical).
  {
    const m = all[0]; const len = Math.min(6, m.end - m.start + 2);
    const v = usable.find((x) => String(x.id) === m.creative_id);
    const dur = Number(v.video_analysis?.duration ?? 0) || m.end;
    const start = Math.max(0, Math.min(m.start, dur - len));
    const clips = [{ creative_id: m.creative_id, start: r1(start), end: r1(Math.min(dur, start + len)) }];
    const length = clips[0].end - clips[0].start;
    ideas.push({
      title: clip(`6-second: ${text.headline}`, 120),
      notes: 'One strong moment with the headline and the call to action: short enough for Stories and Reels. Made by Skyfly\'s rules, not AI.',
      spec: { ...base, formats: ['9x16', '1x1'], clips, headline: { text: text.headline, start: 0, end: r1(Math.min(2.5, length)) }, captions: [], cta: { text: text.cta, start: r1(Math.max(0, length - 2.5)) } },
    });
  }
  // 3. Story: moments in the order they happen in the newest video (up to about 20 s), one caption each.
  {
    const v = usable[0]; const ms = rankedMoments(v).sort((x, y) => x.start - y.start).slice(0, 5);
    const clips = []; let total = 0;
    for (const m of ms) { if (total >= 20) break; const len = Math.min(m.end - m.start, 20 - total); if (len < 0.6) continue; clips.push({ creative_id: String(v.id), start: r1(m.start), end: r1(m.start + len) }); total += len; }
    if (clips.length >= 2) {
      const length = total + (endCard?.seconds ?? 0);
      ideas.push({
        title: clip(`Story: ${text.headline}`, 120),
        notes: 'The best moments in the order they happen, with a caption on each: shows the product in use. Made by Skyfly\'s rules, not AI.',
        spec: { ...base, formats: ['4x5', '9x16'], clips, headline: { text: text.headline, start: 0, end: r1(Math.min(2.5, length)) },
          captions: captionsFor(clips, [text.product, ...lines].filter(Boolean)), cta: { text: text.cta, start: r1(Math.max(0, length - 3)) }, ...(endCard ? { end_card: endCard } : {}) },
      });
    }
  }
  return ideas;
}
