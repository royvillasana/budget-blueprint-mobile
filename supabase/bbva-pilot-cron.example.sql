-- Optional schedule: run only after the Edge Function and one owner account are
-- set up in a dedicated project. Set bbva_pilot_function_url and bbva_pilot_job_key
-- in Vault from the dashboard, never in the repo. Store the same distinct, long
-- random job key in the Edge Function environment as BBVA_PILOT_JOB_KEY.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('bbva-personal-background', '0 7,19 * * *', $job$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'bbva_pilot_function_url'),
    headers := jsonb_build_object('content-type', 'application/json',
      'x-bbva-job-key', (select decrypted_secret from vault.decrypted_secrets where name = 'bbva_pilot_job_key')),
    body := '{"action":"background"}'::jsonb,
    timeout_milliseconds := 24000
  );
$job$);
-- To suspend scheduling: select cron.unschedule('bbva-personal-background');
