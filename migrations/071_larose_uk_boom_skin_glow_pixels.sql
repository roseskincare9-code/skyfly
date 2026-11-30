-- Laros UK Campaign (/p/larose-uk/, business #2 larose-nigeria) also tracks the owner's two ad-account pixels:
--   * boom "Mass" 1798662434594348 (already on all of the business's pages; the UK page's limit excluded it)
--   * Skin Glow "skincare" 1395209215400304 (assigned to the two Nigerian pages only)
-- Both were confirmed in their Meta ad accounts (boom 1710786180007531, Skin Glow 1748876806431046) on 2026-11-30.
-- The page keeps its main pixel 1357015185691765 (loaded by the page's own code). Nothing is removed or switched
-- off; no tracking ID's events, name or other pages change; the Nigerian pages keep exactly what they had.
-- Runs only if the page and both pixels exist in business #2 (production); otherwise it changes nothing.
DO $$
DECLARE page_id BIGINT; mass_id BIGINT; skin_id BIGINT; main_id BIGINT;
BEGIN
  SELECT lp.id INTO page_id FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id
   WHERE lp.slug = 'larose-uk' AND b.id = 2 AND b.slug = 'larose-nigeria';
  SELECT id INTO mass_id FROM tracking_pixels WHERE business_id = 2 AND platform = 'meta' AND pixel_id = '1798662434594348';
  SELECT id INTO skin_id FROM tracking_pixels WHERE business_id = 2 AND platform = 'meta' AND pixel_id = '1395209215400304';
  SELECT id INTO main_id FROM tracking_pixels WHERE business_id = 2 AND platform = 'meta' AND pixel_id = '1357015185691765';
  IF page_id IS NULL OR mass_id IS NULL OR skin_id IS NULL THEN RETURN; END IF;
  -- Skin Glow's pixel is not on all pages: assign it to the UK page too (its Nigerian pages stay assigned).
  INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES (skin_id, page_id) ON CONFLICT DO NOTHING;
  -- The page's limit: its main pixel (if present) plus the two ad-account pixels.
  UPDATE landing_pages SET pixel_allowlist = (
      SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(coalesce(pixel_allowlist, '{}') || ARRAY[main_id, mass_id, skin_id]) AS x WHERE x IS NOT NULL)
   WHERE id = page_id;
  INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details)
  VALUES (2, NULL, 'page.pixels_added', 'landing_page', page_id::text,
          jsonb_build_object('page', 'larose-uk', 'added', ARRAY['meta:1798662434594348', 'meta:1395209215400304'], 'kept', 'meta:1357015185691765',
                             'note', 'Owner request 2026-11-30: UK page tracks boom (Mass) and Skin Glow (skincare) too. No tracking ID was changed, removed or switched off.'));
END $$;
