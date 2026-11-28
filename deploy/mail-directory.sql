-- Run once by install.sh --with-mail: read-only role for the mail server, limited to the three views.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gsm_mail_ro') THEN CREATE ROLE gsm_mail_ro LOGIN; END IF;
END $$;
ALTER ROLE gsm_mail_ro PASSWORD :'ro_password';
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM gsm_mail_ro;
GRANT USAGE ON SCHEMA public TO gsm_mail_ro;
GRANT SELECT ON gsm_mail_accounts, gsm_mail_emails, gsm_mail_group_members TO gsm_mail_ro;
