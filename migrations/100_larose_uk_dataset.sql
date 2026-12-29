-- Laros UK Campaign (/p/larose-uk/, business #2 larose-nigeria) also sends its events to the UK dataset
-- 1842769293503654 ("Uk"), the only dataset of the UK ad account (business "Uk"), confirmed
-- through the owner's Meta connection on 2026-12-29 (created 2026-12-27, had never received an event).
--   * Added as a tracking ID of business #2 for the UK page ONLY (all_pages = false), with the events PageView,
--     ViewContent, AddToCart, InitiateCheckout and Purchase. The page counts Purchase only once an order is marked
--     Paid (purchase_on_payment), server-side, so a visit, a click, an opened checkout or an unpaid order is never
--     a Purchase.
--   * Added to the page's tracking limit (pixel_allowlist), so the page loads it.
-- Nothing is removed or switched off: the page keeps 1357015185691765, Mass and skincare exactly as they are; no
-- other page (the Nigerian pages included) and no other tracking ID changes. The Conversions API token is not
-- part of this: the owner adds it in Skyfly (encrypted, write-only).
-- Runs only if the page exists in business #2 (production); otherwise it changes nothing. Running it twice changes
-- nothing more.
DO $$
DECLARE page_id BIGINT; uk_id BIGINT;
BEGIN
  SELECT lp.id INTO page_id FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id
   WHERE lp.slug = 'larose-uk' AND b.id = 2 AND b.slug = 'larose-nigeria';
  IF page_id IS NULL THEN RETURN; END IF;
  INSERT INTO tracking_pixels (business_id, platform, name, pixel_id, enabled, all_pages, events)
  VALUES (2, 'meta', 'UK dataset (UK ad account)', '1842769293503654', true, false,
          ARRAY['PageView', 'ViewContent', 'AddToCart', 'InitiateCheckout', 'Purchase'])
  ON CONFLICT (business_id, platform, pixel_id) DO NOTHING;
  SELECT id INTO uk_id FROM tracking_pixels WHERE business_id = 2 AND platform = 'meta' AND pixel_id = '1842769293503654';
  INSERT INTO tracking_pixel_pages (tracking_pixel_id, landing_page_id) VALUES (uk_id, page_id) ON CONFLICT DO NOTHING;
  -- The page's limit gains the UK dataset; a page without a limit stays without one (it then loads every ID
  -- assigned to it, the UK dataset included).
  UPDATE landing_pages SET pixel_allowlist = (
      SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(pixel_allowlist || ARRAY[uk_id]) AS x)
   WHERE id = page_id AND pixel_allowlist IS NOT NULL AND NOT (uk_id = ANY(pixel_allowlist));
  IF NOT EXISTS (SELECT 1 FROM audit_log WHERE business_id = 2 AND action = 'page.pixels_added' AND entity_id = page_id::text
                   AND details->'added' ? 'meta:1842769293503654') THEN
    INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details)
    VALUES (2, NULL, 'page.pixels_added', 'landing_page', page_id::text,
            jsonb_build_object('page', 'larose-uk', 'added', jsonb_build_array('meta:1842769293503654'),
                               'note', 'UK dataset of the UK ad account, UK page only. No tracking ID was changed, removed or switched off; no other page changed.'));
  END IF;
END $$;
