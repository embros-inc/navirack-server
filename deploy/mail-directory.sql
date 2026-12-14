-- Run by install.sh --with-mail (and by "navirack update" on an installation made before the rename): read-only role for the mail server, limited to the three views.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'navirack_mail_ro') THEN CREATE ROLE navirack_mail_ro LOGIN; END IF;
END $$;
ALTER ROLE navirack_mail_ro PASSWORD :'ro_password';
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM navirack_mail_ro;
GRANT USAGE ON SCHEMA public TO navirack_mail_ro;
GRANT SELECT ON navirack_mail_accounts, navirack_mail_emails, navirack_mail_group_members TO navirack_mail_ro;
