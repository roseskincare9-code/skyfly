-- A business's own identity inside Skyfly (web, mobile app, emails): display name, short profile line, two
-- colours and an optional logo (PNG / JPEG / WebP, at most 300 KB; SVG is refused because it can carry script).
-- Read only through the business's own workspace (membership check), so one business never sees another's.
CREATE TABLE business_branding (
  business_id bigint PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  display_name text CHECK (display_name IS NULL OR length(display_name) BETWEEN 1 AND 80),
  tagline text CHECK (tagline IS NULL OR length(tagline) <= 140),
  primary_color text CHECK (primary_color IS NULL OR primary_color ~ '^#[0-9a-f]{6}$'),
  accent_color text CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9a-f]{6}$'),
  logo bytea CHECK (logo IS NULL OR octet_length(logo) <= 307200),
  logo_mime text CHECK (logo_mime IS NULL OR logo_mime IN ('image/png', 'image/jpeg', 'image/webp')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by bigint REFERENCES users(id) ON DELETE SET NULL
);
