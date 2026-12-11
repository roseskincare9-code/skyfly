-- Row-level security, stage 1 (docs/rls-roadmap.md; docs/isolation-audit-2026-12-11.md, W2).
--
-- Every business-owned table (the 59 tables with a NOT NULL business_id; see test/tenant-schema.test.js) gets one
-- policy (the setting is read once per query, as a sub-select), enforced even for the table owner (FORCE):
--   * when a business context is set for the transaction (set_config('skyfly.business_id', '<id>', true), done by
--     withBusiness() in src/lib/tenantContext.js), a query sees, inserts, changes and deletes ONLY that business's
--     rows; another business's rows don't exist for it;
--   * when no context is set, nothing changes. This is how every existing query runs today.
-- So this stage changes no existing behaviour. It adds a database-enforced boundary for every code path that sets the
-- context, and later stages move code paths onto it. The final stage turns "no context" into "no rows" (fail closed).
--
-- The setting is transaction-local (the third argument of set_config is true), so it ends with the transaction and
-- a pooled connection can never carry one request's business into the next.
-- Child tables (order_items, page_versions, ...) reach their business through a parent; they follow in stage 2.
-- Reverse: migrations/rollback/092_rls_stage1_down.sql (drops the policies and disables RLS; no data change).

CREATE OR REPLACE FUNCTION skyfly_tenant() RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('skyfly.business_id', true), '')::bigint
$$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'ad_action_log', 'ad_alerts', 'ad_analyses', 'ad_builds', 'ad_connections', 'ad_creatives', 
    'ad_finance_allocations', 'ad_finance_templates', 'ad_finance_viewers', 'ad_items', 'ad_messages', 
    'ad_monitor_settings', 'ad_onboarding', 'ad_profiles', 'additional_pixels', 'api_keys', 'audience_plans', 
    'business_branding', 'business_invites', 'business_members', 'business_onboarding', 'campaign_strategies', 
    'checkout_sessions', 'cloudy_activity', 'cloudy_permissions', 'cloudy_tasks', 'cloudy_usage', 
    'email_automation_steps', 'email_automations', 'email_contacts', 'email_messages', 'email_settings', 
    'email_templates', 'landing_pages', 'meta_oauth_grants', 'meta_oauth_states', 'orders', 
    'payment_connections', 'payment_oauth_states', 'payment_transactions', 'pixel_settings', 'products', 
    'research_reports', 'sheet_connections', 'sheet_recoveries', 'stripe_link_payments', 'stripe_link_webhooks', 
    'subscription_payments', 'subscription_reminders', 'telegram_chats', 'telegram_connections', 
    'telegram_messages', 'tracking_pixels', 'trial_reminders', 'video_concepts', 'video_jobs', 'wa_leads', 
    'wordpress_changes', 'wordpress_connections'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS skyfly_tenant ON %I', t);
    EXECUTE format('CREATE POLICY skyfly_tenant ON %I USING ((SELECT skyfly_tenant()) IS NULL OR business_id = (SELECT skyfly_tenant()))'
                   ' WITH CHECK ((SELECT skyfly_tenant()) IS NULL OR business_id = (SELECT skyfly_tenant()))', t);
  END LOOP;
END $$;
