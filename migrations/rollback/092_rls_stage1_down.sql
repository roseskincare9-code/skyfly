-- Reverses migrations/092_rls_stage1.sql. It changes no data: it only removes the policies and switches row-level
-- security off on the 59 tables. Run it by hand (psql, as the database owner), then delete the line
-- '092_rls_stage1.sql' from schema_migrations only if the forward migration should run again later.
-- It is in a sub-folder, so src/migrate.js never runs it on its own.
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
    EXECUTE format('DROP POLICY IF EXISTS skyfly_tenant ON %I', t);
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS skyfly_tenant();
