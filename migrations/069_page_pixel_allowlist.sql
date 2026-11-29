-- A page can be limited to chosen tracking IDs of its business (pixel_allowlist: tracking_pixels ids).
-- NULL (every existing page): the page keeps exactly its current tracking, i.e. every tracking ID of its
-- business that is on all pages or assigned to it. An ID's own settings (all pages, events, other pages)
-- are never changed by this: it only stops sending events from the listed page.
ALTER TABLE landing_pages ADD COLUMN pixel_allowlist BIGINT[];

-- Laros UK Campaign (/p/larose-uk/, business #2 larose-nigeria): only the business's main Meta pixel
-- 1357015185691765, the one the owner's UK page loads itself. The business's other tracking IDs stay on
-- all their other pages (the Nigerian pages and pages added later) exactly as they are. Runs once and
-- only if the page and the pixel exist and the page has no allowlist yet.
UPDATE landing_pages lp SET pixel_allowlist = ARRAY[tp.id]
  FROM businesses b, tracking_pixels tp
 WHERE lp.slug = 'larose-uk' AND lp.business_id = b.id AND b.id = 2 AND b.slug = 'larose-nigeria'
   AND tp.business_id = b.id AND tp.platform = 'meta' AND tp.pixel_id = '1357015185691765'
   AND lp.pixel_allowlist IS NULL;
INSERT INTO audit_log (business_id, user_id, action, entity_type, entity_id, details)
SELECT lp.business_id, NULL, 'page.pixels_limited', 'landing_page', lp.id::text,
       jsonb_build_object('page', lp.slug, 'only', ARRAY['meta:1357015185691765'], 'note', 'Other tracking IDs of the business keep all their other pages; none was changed, removed or switched off.')
  FROM landing_pages lp JOIN businesses b ON b.id = lp.business_id
 WHERE lp.slug = 'larose-uk' AND b.id = 2 AND b.slug = 'larose-nigeria' AND lp.pixel_allowlist IS NOT NULL;
