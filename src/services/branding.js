// A business's own identity in Skyfly: display name, profile line, colours and logo. Every business has a
// usable identity from the moment it is created (its name, initials and a colour picked from its ID), so
// "Glow Beauty Empire" sees its own name and badge at once; the owner can add a logo and colours later.
// Only ever read for a business the caller may open (the workspace / API access checks run first).

// Starting colours: dark enough for white text (contrast ≥ 4.5 : 1).
export const PALETTE = ['#8a2650', '#4f46e5', '#0f766e', '#b45309', '#7c3aed', '#be123c', '#1d4ed8', '#15803d'];
export const defaultColor = (businessId) => PALETTE[Number(businessId) % PALETTE.length];
export const initialsOf = (s) => String(s || '').split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).slice(0, 2).map((w) => w.match(/[A-Za-z0-9]/)[0]).join('').toUpperCase() || 'S';

// WCAG contrast ratio of a colour against white.
export function contrastWithWhite(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  const L = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  return 1.05 / (L + 0.05);
}

export class BrandingError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export async function brandingFor(pool, businessId) {
  const { rows: [r] } = await pool.query(
    `SELECT b.name, br.display_name, br.tagline, br.primary_color, br.accent_color, br.logo IS NOT NULL AS has_logo, br.updated_at
       FROM businesses b LEFT JOIN business_branding br ON br.business_id = b.id WHERE b.id = $1`, [businessId]);
  if (!r) return null;
  const name = r.display_name || r.name;
  const primary = r.primary_color || defaultColor(businessId);
  return {
    display_name: name, initials: initialsOf(name), tagline: r.tagline ?? null,
    primary_color: primary, accent_color: r.accent_color || primary,
    has_logo: r.has_logo, logo_version: r.updated_at ? new Date(r.updated_at).getTime() : 0,
  };
}

const hex = (v) => { const s = String(v ?? '').trim().toLowerCase(); return s ? s : null; };
export async function saveBranding(pool, { businessId, userId, body }) {
  const displayName = String(body.display_name ?? '').trim().slice(0, 81) || null;
  const tagline = String(body.tagline ?? '').trim() || null;
  const primary = hex(body.primary_color); const accent = hex(body.accent_color);
  if (displayName && displayName.length > 80) throw new BrandingError('Keep the display name to 80 characters.');
  if (tagline && tagline.length > 140) throw new BrandingError('Keep the profile line to 140 characters.');
  for (const [label, c] of [['main colour', primary], ['accent colour', accent]]) {
    if (c && !/^#[0-9a-f]{6}$/.test(c)) throw new BrandingError(`The ${label} must be a colour like #8a2650.`);
  }
  if (primary && contrastWithWhite(primary) < 4.5) throw new BrandingError('The main colour is too light for white text to be readable on it. Choose a darker shade.');
  await pool.query(
    `INSERT INTO business_branding (business_id, display_name, tagline, primary_color, accent_color, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (business_id) DO UPDATE SET display_name = EXCLUDED.display_name, tagline = EXCLUDED.tagline, primary_color = EXCLUDED.primary_color,
       accent_color = EXCLUDED.accent_color, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [businessId, displayName, tagline, primary, accent, userId]);
}

// The file's own first bytes decide its type (the browser's claim is ignored). SVG and anything else is refused.
export function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}
export const MAX_LOGO = 300 * 1024;
export async function setLogo(pool, { businessId, userId, data }) {
  if (!data?.length) throw new BrandingError('Choose a logo file.');
  if (data.length > MAX_LOGO) throw new BrandingError('The logo is larger than 300 KB. Use a smaller PNG, JPEG or WebP image.');
  const mime = sniffImage(data);
  if (!mime) throw new BrandingError('The logo must be a PNG, JPEG or WebP image.');
  await pool.query(
    `INSERT INTO business_branding (business_id, logo, logo_mime, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (business_id) DO UPDATE SET logo = EXCLUDED.logo, logo_mime = EXCLUDED.logo_mime, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [businessId, data, mime, userId]);
}
export async function removeLogo(pool, { businessId, userId }) {
  await pool.query('UPDATE business_branding SET logo = NULL, logo_mime = NULL, updated_by = $2, updated_at = now() WHERE business_id = $1', [businessId, userId]);
}
export async function logoOf(pool, businessId) {
  const { rows: [r] } = await pool.query('SELECT logo, logo_mime FROM business_branding WHERE business_id = $1 AND logo IS NOT NULL', [businessId]);
  return r ?? null;
}
