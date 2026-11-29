-- Run separately in Supabase's SQL editor after deployment, with pg_cron,
-- pg_net and Vault available. This schedules both workers once per minute,
-- without depending on a Vercel plan's Cron frequency limits.
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- First create these two secrets in Supabase Vault (or use vault.create_secret):
-- fatropay_base_url   -> https://YOUR-DEPLOYMENT.vercel.app (no trailing slash)
-- fatropay_cron_secret -> the exact CRON_SECRET configured in Vercel
-- Never use a Supabase API key or MASTER_KEY for the scheduler secret.
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name='fatropay_base_url')
 OR NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE name='fatropay_cron_secret') THEN
  RAISE EXCEPTION 'Create fatropay_base_url and fatropay_cron_secret in Vault first';
 END IF;
END $$;

SELECT cron.schedule('fatropay-settlements','* * * * *',$job$
 SELECT net.http_get(
  url:=(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='fatropay_base_url')||'/api/cron/settlements',
  headers:=jsonb_build_object('Authorization','Bearer '||(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='fatropay_cron_secret')),
  timeout_milliseconds:=170000
 );
$job$);
SELECT cron.schedule('fatropay-webhooks','* * * * *',$job$
 SELECT net.http_get(
  url:=(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='fatropay_base_url')||'/api/cron/webhooks',
  headers:=jsonb_build_object('Authorization','Bearer '||(SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name='fatropay_cron_secret')),
  timeout_milliseconds:=170000
 );
$job$);
-- Inspect cron.job_run_details and net._http_response to verify execution.
