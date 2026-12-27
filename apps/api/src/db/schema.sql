-- Navirack schema v1 (MVP). Idempotent: every statement uses IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS plans (
  id               SERIAL PRIMARY KEY,
  name             TEXT NOT NULL UNIQUE,
  max_sites        INTEGER NOT NULL DEFAULT 5,
  cpu_limit        NUMERIC NOT NULL DEFAULT 1,
  memory_mb        INTEGER NOT NULL DEFAULT 512,
  disk_mb          INTEGER NOT NULL DEFAULT 5120,
  php_memory_max   TEXT NOT NULL DEFAULT '512M',
  backup_retention_days INTEGER NOT NULL DEFAULT 14,
  allow_sleep      BOOLEAN NOT NULL DEFAULT TRUE,
  mail_per_hour    INTEGER NOT NULL DEFAULT 200,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS clients (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  plan_id     INTEGER NOT NULL REFERENCES plans(id),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','terminated')),
  terms_accepted_at TIMESTAMPTZ,
  terms_version TEXT,
  orchestrator_ref TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('superadmin','technician','client')),
  client_id     INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  client_role   TEXT CHECK (client_role IN ('owner','collaborator')),
  totp_secret   TEXT,
  disabled      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((role = 'client') = (client_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash      TEXT PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  impersonator_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  ip              TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sites (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  slug         TEXT NOT NULL,
  runtime_pack TEXT NOT NULL,
  mode         TEXT NOT NULL CHECK (mode IN ('git','files')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (client_id, slug)
);

-- Per-site permissions for client collaborators (owners have all rights on their sites).
CREATE TABLE IF NOT EXISTS site_permissions (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  site_id     INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  permissions JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (user_id, site_id)
);

CREATE TABLE IF NOT EXISTS environments (
  id               SERIAL PRIMARY KEY,
  site_id          INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  slug             TEXT NOT NULL UNIQUE,
  runtime_branch   TEXT NOT NULL,
  runtime_variant  TEXT NOT NULL,
  version_policy   TEXT NOT NULL DEFAULT 'track' CHECK (version_policy IN ('track','pin')),
  pinned_patch     TEXT,
  domains          JSONB NOT NULL DEFAULT '[]',
  status           TEXT NOT NULL DEFAULT 'stopped'
                   CHECK (status IN ('provisioning','running','stopped','sleeping','deploying','suspended','error')),
  sleep_after_min  INTEGER,
  git_repo         TEXT,
  git_branch       TEXT,
  settings         JSONB NOT NULL DEFAULT '{}',
  env_vars         JSONB NOT NULL DEFAULT '{}',
  orchestrator_ref TEXT,
  deploy_frozen    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (site_id, name)
);

CREATE TABLE IF NOT EXISTS config_revisions (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  number         INTEGER NOT NULL,
  settings       JSONB NOT NULL,
  runtime_branch TEXT NOT NULL,
  runtime_variant TEXT NOT NULL,
  author_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  note           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment_id, number)
);

CREATE TABLE IF NOT EXISTS deployments (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  number         INTEGER NOT NULL,
  trigger        TEXT NOT NULL CHECK (trigger IN ('push','manual','api','schedule','rollback','config','runtime','security')),
  author_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  git_ref        TEXT,
  commit_sha     TEXT,
  commit_message TEXT,
  status         TEXT NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  image_tag      TEXT,
  rollback_of    INTEGER REFERENCES deployments(id) ON DELETE SET NULL,
  orchestrator_ref TEXT,
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment_id, number)
);

CREATE TABLE IF NOT EXISTS deployment_steps (
  id            SERIAL PRIMARY KEY,
  deployment_id INTEGER NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','skipped')),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  UNIQUE (deployment_id, position)
);

CREATE TABLE IF NOT EXISTS deployment_logs (
  id            BIGSERIAL PRIMARY KEY,
  deployment_id INTEGER NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  step          INTEGER,
  level         TEXT NOT NULL DEFAULT 'info',
  line          TEXT NOT NULL,
  at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deployment_logs_dep ON deployment_logs (deployment_id, id);

-- Operation queue. At most one running operation per environment (enforced by the worker + partial unique index).
CREATE TABLE IF NOT EXISTS operations (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER REFERENCES environments(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL,
  payload        JSONB NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  requested_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS operations_one_running_per_env
  ON operations (environment_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS operations_queue ON operations (status, id);
-- What just finished, for the activity of the top bar.
CREATE INDEX IF NOT EXISTS operations_finished ON operations (finished_at);

CREATE TABLE IF NOT EXISTS access_accounts (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('sftp','ssh')),
  username       TEXT NOT NULL UNIQUE,
  label          TEXT,
  password_hash  TEXT,
  public_keys    JSONB NOT NULL DEFAULT '[]',
  root_path      TEXT NOT NULL DEFAULT '/',
  permission     TEXT NOT NULL DEFAULT 'rw' CHECK (permission IN ('ro','rw','rw-nodelete')),
  expires_at     TIMESTAMPTZ,
  allowed_ips    JSONB NOT NULL DEFAULT '[]',
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  is_primary     BOOLEAN NOT NULL DEFAULT FALSE,
  failed_logins  INTEGER NOT NULL DEFAULT 0,
  locked_until   TIMESTAMPTZ,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS access_sessions (
  id             BIGSERIAL PRIMARY KEY,
  account_id     INTEGER REFERENCES access_accounts(id) ON DELETE SET NULL,
  environment_id INTEGER REFERENCES environments(id) ON DELETE CASCADE,
  protocol       TEXT NOT NULL,
  ip             TEXT,
  port           INTEGER,
  success        BOOLEAN NOT NULL,
  reason         TEXT,
  at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS databases (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL UNIQUE REFERENCES environments(id) ON DELETE CASCADE,
  engine         TEXT NOT NULL DEFAULT 'mariadb',
  name           TEXT NOT NULL UNIQUE,
  username       TEXT NOT NULL UNIQUE,
  password_enc   TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS backups (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('manual','scheduled','pre-change','evidence')),
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','expired')),
  snapshot_ref   TEXT,
  size_bytes     BIGINT,
  note           TEXT,
  retain_until   TIMESTAMPTZ,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_events (
  id              BIGSERIAL PRIMARY KEY,
  at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  impersonator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  client_id       INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  environment_id  INTEGER REFERENCES environments(id) ON DELETE SET NULL,
  action          TEXT NOT NULL,
  details         JSONB NOT NULL DEFAULT '{}',
  ip              TEXT
);
CREATE INDEX IF NOT EXISTS audit_env ON audit_events (environment_id, id);
CREATE INDEX IF NOT EXISTS audit_client ON audit_events (client_id, id);

CREATE TABLE IF NOT EXISTS mail_outbox (
  id          BIGSERIAL PRIMARY KEY,
  to_address  TEXT NOT NULL,
  template    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  critical    BOOLEAN NOT NULL DEFAULT FALSE,
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS runtime_branches (
  pack        TEXT NOT NULL,
  branch      TEXT NOT NULL,
  latest_patch TEXT,
  released_at DATE,
  eol_at      DATE,
  lts         BOOLEAN NOT NULL DEFAULT FALSE,
  status      TEXT NOT NULL CHECK (status IN ('candidate','managed','legacy','eol','retired')),
  published   BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (pack, branch)
);

CREATE TABLE IF NOT EXISTS compliance_checks (
  control_id  TEXT PRIMARY KEY,
  status      TEXT NOT NULL CHECK (status IN ('pass','fail','na','unknown')),
  evidence    JSONB NOT NULL DEFAULT '{}',
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v2 additions (beyond MVP)
ALTER TABLE environments ADD COLUMN IF NOT EXISTS webhook_secret TEXT;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS backup_hour INTEGER NOT NULL DEFAULT 2;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_confirmed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT;

CREATE TABLE IF NOT EXISTS scheduler_runs (
  job        TEXT PRIMARY KEY,
  last_run   TIMESTAMPTZ NOT NULL
);

-- WordPress inventory (one row per component per environment), refreshed by the agent.
CREATE TABLE IF NOT EXISTS wp_components (
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  type       TEXT NOT NULL CHECK (type IN ('core','plugin','theme')),
  slug       TEXT NOT NULL,
  version    TEXT NOT NULL,
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  premium    BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (environment_id, type, slug)
);

-- Vulnerability feed (Wordfence Intelligence v3 / OSV), normalized.
CREATE TABLE IF NOT EXISTS vulnerabilities (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL,
  title       TEXT NOT NULL,
  type        TEXT NOT NULL,
  slug        TEXT NOT NULL,
  affected_from TEXT,
  affected_to   TEXT NOT NULL,
  to_inclusive  BOOLEAN NOT NULL DEFAULT TRUE,
  patched_in  TEXT,
  cvss        NUMERIC,
  kev         BOOLEAN NOT NULL DEFAULT FALSE,
  unauthenticated BOOLEAN NOT NULL DEFAULT FALSE,
  published_at TIMESTAMPTZ,
  references_json JSONB NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS vulnerabilities_slug ON vulnerabilities (type, slug);

-- Findings = vulnerability x environment (or malware detection).
CREATE TABLE IF NOT EXISTS findings (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('vulnerability','malware')),
  ref            TEXT NOT NULL,
  priority       TEXT NOT NULL CHECK (priority IN ('P0','P1','P2','P3')),
  title          TEXT NOT NULL,
  component      TEXT,
  installed_version TEXT,
  fixed_version  TEXT,
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','fixing','fixed','quarantined','ignored','false_positive')),
  details        JSONB NOT NULL DEFAULT '{}',
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at    TIMESTAMPTZ,
  UNIQUE (environment_id, kind, ref)
);

CREATE TABLE IF NOT EXISTS quarantine (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  finding_id     INTEGER REFERENCES findings(id) ON DELETE SET NULL,
  original_path  TEXT NOT NULL,
  sha256         TEXT NOT NULL,
  signature      TEXT NOT NULL,
  file_class     TEXT NOT NULL,
  storage_ref    TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held','restored','deleted')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL DEFAULT now() + interval '30 days'
);

-- DSA notice & action (controls I1, I2)
CREATE TABLE IF NOT EXISTS abuse_reports (
  id           SERIAL PRIMARY KEY,
  url          TEXT NOT NULL,
  category     TEXT NOT NULL,
  description  TEXT NOT NULL,
  reporter_email TEXT,
  reporter_ip  TEXT,
  environment_id INTEGER REFERENCES environments(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','reviewing','actioned','rejected')),
  decision     TEXT,
  decided_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at   TIMESTAMPTZ
);
ALTER TABLE findings ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;

-- v3: scheduled tasks (cron) per environment
CREATE TABLE IF NOT EXISTS cron_jobs (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  schedule       TEXT NOT NULL,
  command        TEXT NOT NULL,
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  timeout_s      INTEGER NOT NULL DEFAULT 300,
  next_run_at    TIMESTAMPTZ,
  last_status    TEXT,
  failures       INTEGER NOT NULL DEFAULT 0,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cron_jobs_due ON cron_jobs (next_run_at) WHERE enabled;

CREATE TABLE IF NOT EXISTS cron_runs (
  id          SERIAL PRIMARY KEY,
  job_id      INTEGER NOT NULL REFERENCES cron_jobs(id) ON DELETE CASCADE,
  trigger     TEXT NOT NULL DEFAULT 'schedule',
  status      TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','skipped')),
  exit_code   INTEGER,
  output      TEXT,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS cron_runs_one_running ON cron_runs (job_id) WHERE status = 'running';

-- v3: outgoing mail from sites (SMTP gateway asks the panel: auth + per-message policy)
ALTER TABLE plans ADD COLUMN IF NOT EXISTS mail_per_hour INTEGER NOT NULL DEFAULT 100;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS mail_per_day INTEGER NOT NULL DEFAULT 500;

CREATE TABLE IF NOT EXISTS mail_accounts (
  environment_id INTEGER PRIMARY KEY REFERENCES environments(id) ON DELETE CASCADE,
  username       TEXT NOT NULL UNIQUE,
  password_hash  TEXT NOT NULL,
  mode           TEXT NOT NULL DEFAULT 'deliver' CHECK (mode IN ('deliver','capture','disabled')),
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','blocked')),
  blocked_reason TEXT,
  blocked_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mail_log (
  id             BIGSERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  sender         TEXT NOT NULL,
  recipients     INTEGER NOT NULL,
  first_rcpt     TEXT,
  size_bytes     INTEGER,
  action         TEXT NOT NULL CHECK (action IN ('accept','capture','defer','reject')),
  reason         TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mail_log_env_time ON mail_log (environment_id, created_at DESC);

-- v3: in-app notifications (critical alerts never rely on e-mail alone) and e-mail preferences
CREATE TABLE IF NOT EXISTS notifications (
  id         BIGSERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family     TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT,
  critical   BOOLEAN NOT NULL DEFAULT FALSE,
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user ON notifications (user_id, id DESC);

CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family   TEXT NOT NULL,
  email    BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, family)
);

-- v3: resource usage samples (every 5 min, kept 7 days)
CREATE TABLE IF NOT EXISTS usage_samples (
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  cpu_pct        REAL NOT NULL,
  mem_mb         INTEGER NOT NULL,
  disk_mb        INTEGER NOT NULL,
  PRIMARY KEY (environment_id, at)
);

-- v5: hosted mailboxes. Stalwart reads accounts through the navirack_mail_* views (read-only role), the panel writes.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS mailboxes_max INTEGER NOT NULL DEFAULT 10;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS mailbox_quota_mb INTEGER NOT NULL DEFAULT 2048;

CREATE TABLE IF NOT EXISTS mail_domains (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  domain       TEXT NOT NULL UNIQUE,
  dkim_selector TEXT NOT NULL DEFAULT 'navirack',
  dkim_public  TEXT NOT NULL,
  dkim_private_enc TEXT NOT NULL,
  catch_all    TEXT,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mailboxes (
  id           SERIAL PRIMARY KEY,
  domain_id    INTEGER NOT NULL REFERENCES mail_domains(id) ON DELETE CASCADE,
  address      TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  quota_mb     INTEGER NOT NULL,
  active       BOOLEAN NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mail_aliases (
  id          SERIAL PRIMARY KEY,
  domain_id   INTEGER NOT NULL REFERENCES mail_domains(id) ON DELETE CASCADE,
  address     TEXT NOT NULL UNIQUE,
  mailbox_ids INTEGER[] NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Stalwart SQL directory reference schema (accounts / emails / group_members), as views.
-- An alias with one target is an extra address of that mailbox; with several it is a group (distribution list).
CREATE OR REPLACE VIEW navirack_mail_accounts AS
  SELECT m.address AS name, m.password_hash AS secret, m.display_name AS description, 'individual'::text AS type, (m.active AND d.active) AS active
    FROM mailboxes m JOIN mail_domains d ON d.id = m.domain_id
  UNION ALL
  SELECT a.address, NULL, 'Liste de diffusion', 'group', d.active
    FROM mail_aliases a JOIN mail_domains d ON d.id = a.domain_id WHERE cardinality(a.mailbox_ids) > 1;

CREATE OR REPLACE VIEW navirack_mail_emails AS
  SELECT m.address AS name, a.address
    FROM mail_aliases a JOIN mailboxes m ON m.id = a.mailbox_ids[1] WHERE cardinality(a.mailbox_ids) = 1;

CREATE OR REPLACE VIEW navirack_mail_group_members AS
  SELECT m.address AS name, a.address AS member_of
    FROM mail_aliases a JOIN mailboxes m ON m.id = ANY (a.mailbox_ids) WHERE cardinality(a.mailbox_ids) > 1;

-- v6: web rules per environment (HTTPS, HSTS, canonical host, redirects, IP allow-list, password protection)
ALTER TABLE environments ADD COLUMN IF NOT EXISTS web_rules JSONB NOT NULL DEFAULT '{}'::jsonb;

-- v7: uptime checks (every 5 min for running sites, kept 30 days)
CREATE TABLE IF NOT EXISTS uptime_checks (
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  ok             BOOLEAN NOT NULL,
  status         INTEGER,
  ms             INTEGER,
  error          TEXT,
  PRIMARY KEY (environment_id, at)
);
ALTER TABLE environments ADD COLUMN IF NOT EXISTS uptime_state TEXT NOT NULL DEFAULT 'unknown';

-- v8: WordPress automatic update policy per environment
ALTER TABLE environments ADD COLUMN IF NOT EXISTS wp_auto_update TEXT NOT NULL DEFAULT 'none';

-- v9: personal API tokens (Bearer nvk_pat_…, gsm_… before the rename to Navirack); only the hash is stored
CREATE TABLE IF NOT EXISTS api_tokens (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  prefix        TEXT NOT NULL,
  read_only     BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at    TIMESTAMPTZ,
  last_used_at  TIMESTAMPTZ,
  last_used_ip  TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v10: service announcements (maintenance, incidents) shown as a banner to every user
CREATE TABLE IF NOT EXISTS announcements (
  id          SERIAL PRIMARY KEY,
  level       TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info','maintenance','incident')),
  title       TEXT NOT NULL,
  body        TEXT NOT NULL DEFAULT '',
  starts_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ends_at     TIMESTAMPTZ,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v11: features switched off per plan (empty = everything included, so existing plans keep all features)
ALTER TABLE plans ADD COLUMN IF NOT EXISTS disabled_features TEXT[] NOT NULL DEFAULT '{}';

-- v12: outgoing webhooks (signed JSON events, delivered from an outbox with retries)
CREATE TABLE IF NOT EXISTS webhooks (
  id               SERIAL PRIMARY KEY,
  client_id        INTEGER REFERENCES clients(id) ON DELETE CASCADE,   -- NULL: platform-wide (staff)
  url              TEXT NOT NULL,
  secret_enc       TEXT NOT NULL,
  events           TEXT[] NOT NULL DEFAULT '{*}',
  active           BOOLEAN NOT NULL DEFAULT TRUE,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_status      INTEGER,
  last_delivery_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id              BIGSERIAL PRIMARY KEY,
  webhook_id      INTEGER NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event           TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  response_status INTEGER,
  error           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_queue ON webhook_deliveries (status, next_at);

-- v13: backup destinations, schedules, keep-or-revert restores, platform-wide backups
CREATE TABLE IF NOT EXISTS backup_targets (
  id                SERIAL PRIMARY KEY,
  name              TEXT NOT NULL,
  provider          TEXT NOT NULL CHECK (provider IN ('local','aws','r2','b2','wasabi','minio','other')),
  endpoint          TEXT,
  bucket            TEXT,
  region            TEXT,
  prefix            TEXT NOT NULL DEFAULT 'navirack',
  access_key        TEXT,
  secret_enc        TEXT,
  repo_password_enc TEXT NOT NULL,
  is_default        BOOLEAN NOT NULL DEFAULT FALSE,
  last_check_at     TIMESTAMPTZ,
  last_check_ok     BOOLEAN,
  last_check_detail TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS backup_targets_one_default ON backup_targets (is_default) WHERE is_default;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS backups_per_day_max INTEGER NOT NULL DEFAULT 4;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS backup_hours INTEGER[];
ALTER TABLE environments ADD COLUMN IF NOT EXISTS backup_keep_last INTEGER;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS backup_target_id INTEGER REFERENCES backup_targets(id) ON DELETE SET NULL;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS target_id INTEGER REFERENCES backup_targets(id) ON DELETE SET NULL;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS platform_backup_id INTEGER;
ALTER TABLE backups DROP CONSTRAINT IF EXISTS backups_kind_check;
ALTER TABLE backups ADD CONSTRAINT backups_kind_check CHECK (kind IN ('manual','scheduled','pre-change','evidence','platform'));
CREATE TABLE IF NOT EXISTS platform_backups (
  id             SERIAL PRIMARY KEY,
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','partial','failed')),
  target_id      INTEGER REFERENCES backup_targets(id) ON DELETE SET NULL,
  note           TEXT,
  panel_ref      TEXT,
  panel_bytes    BIGINT,
  error          TEXT,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at    TIMESTAMPTZ
);
-- A restore stays "to decide" until it is kept or reverted (automatically kept after the deadline).
CREATE TABLE IF NOT EXISTS restores (
  id                  SERIAL PRIMARY KEY,
  environment_id      INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  backup_id           INTEGER REFERENCES backups(id) ON DELETE SET NULL,
  safety_backup_id    INTEGER REFERENCES backups(id) ON DELETE SET NULL,
  platform_restore_id INTEGER,
  status              TEXT NOT NULL DEFAULT 'to_decide' CHECK (status IN ('to_decide','kept','reverting','reverted','revert_failed')),
  decide_before       TIMESTAMPTZ NOT NULL,
  decided_by          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS restores_one_open ON restores (environment_id) WHERE status IN ('to_decide','reverting');
CREATE TABLE IF NOT EXISTS platform_restores (
  id                 SERIAL PRIMARY KEY,
  platform_backup_id INTEGER REFERENCES platform_backups(id) ON DELETE SET NULL,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v14: server monitoring history, SSH access to the host, daily log archives
CREATE TABLE IF NOT EXISTS host_samples (          -- one per minute, kept 48 hours
  at            TIMESTAMPTZ PRIMARY KEY,
  cpu_pct       REAL NOT NULL,
  load1         REAL NOT NULL,
  mem_used_mb   INTEGER NOT NULL,
  mem_total_mb  INTEGER NOT NULL,
  disk_used_gb  REAL,
  disk_total_gb REAL,
  panel_rss_mb  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS host_samples_hourly (   -- averages and peaks, kept 90 days
  hour          TIMESTAMPTZ PRIMARY KEY,
  cpu_avg       REAL NOT NULL, cpu_max REAL NOT NULL,
  load_max      REAL NOT NULL,
  mem_used_avg  INTEGER NOT NULL, mem_used_max INTEGER NOT NULL, mem_total_mb INTEGER NOT NULL,
  disk_used_gb  REAL, disk_total_gb REAL,
  panel_rss_max INTEGER NOT NULL
);
-- SSH to the host: daily counters per address (raw lines stay in the compressed daily archives).
CREATE TABLE IF NOT EXISTS host_access_daily (
  day       DATE NOT NULL,
  ip        TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('failure','invalid_user','success')),
  count     INTEGER NOT NULL DEFAULT 0,
  users     TEXT[] NOT NULL DEFAULT '{}',
  first_at  TIMESTAMPTZ NOT NULL,
  last_at   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (day, ip, kind)
);
CREATE TABLE IF NOT EXISTS host_logins (
  id      BIGSERIAL PRIMARY KEY,
  at      TIMESTAMPTZ NOT NULL,
  username TEXT NOT NULL,
  ip      TEXT NOT NULL,
  method  TEXT,
  new_ip  BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS host_logins_at ON host_logins (at DESC);
CREATE TABLE IF NOT EXISTS log_archives (
  id                SERIAL PRIMARY KEY,
  day               DATE NOT NULL,
  name              TEXT NOT NULL,
  original_bytes    BIGINT NOT NULL,
  compressed_bytes  BIGINT NOT NULL,
  sha256            TEXT NOT NULL,
  deleted_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (day, name)
);
DELETE FROM scheduler_runs WHERE job='host-auth-cursor';

-- v15: web terminal sessions (one disposable ed25519 key per session, no password)
CREATE TABLE IF NOT EXISTS terminal_sessions (
  id             TEXT PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  public_key     TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','open','closed','expired')),
  ip             TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_at      TIMESTAMPTZ,
  closed_at      TIMESTAMPTZ,
  bytes_in       BIGINT NOT NULL DEFAULT 0,
  bytes_out      BIGINT NOT NULL DEFAULT 0,
  close_reason   TEXT
);
CREATE INDEX IF NOT EXISTS terminal_sessions_env ON terminal_sessions (environment_id, created_at DESC);

-- v16: resellers (one level: a reseller client owns sub-clients) and white label
ALTER TABLE clients ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES clients(id) ON DELETE RESTRICT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS is_reseller BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS reseller_max_clients INTEGER;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS reseller_max_sites INTEGER;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS disabled_features TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS suspended_via_parent BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS clients_parent ON clients (parent_id);
CREATE TABLE IF NOT EXISTS reseller_plans (
  reseller_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  plan_id     INTEGER NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  PRIMARY KEY (reseller_id, plan_id)
);
CREATE TABLE IF NOT EXISTS brandings (
  id            SERIAL PRIMARY KEY,
  client_id     INTEGER UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
  product_name  TEXT NOT NULL,
  logo          TEXT,
  primary_color TEXT,
  support_email TEXT,
  support_url   TEXT,
  hostnames     TEXT[] NOT NULL DEFAULT '{}',
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS brandings_platform ON brandings ((client_id IS NULL)) WHERE client_id IS NULL;

-- v17: site imports (cPanel full backups, WordPress or static archives) into an environment
CREATE TABLE IF NOT EXISTS site_imports (
  id               SERIAL PRIMARY KEY,
  environment_id   INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  source           TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  report           JSONB,
  error            TEXT,
  safety_backup_id INTEGER REFERENCES backups(id) ON DELETE SET NULL,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS site_imports_env ON site_imports (environment_id, created_at DESC);

-- v18: modules. A module is a separate service (any language, usually a container next to the panel):
-- it receives the platform events (signed), may veto some actions before they happen (before-hooks),
-- may call the API with its own service account, and may add a link to its own screens.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_service BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS modules (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  version       TEXT NOT NULL,
  description   TEXT,
  base_url      TEXT NOT NULL,
  manifest      JSONB NOT NULL,
  enabled       BOOLEAN NOT NULL DEFAULT FALSE,
  fail_mode     TEXT NOT NULL DEFAULT 'open' CHECK (fail_mode IN ('open','closed')),
  secret_enc    TEXT NOT NULL,
  webhook_id    INTEGER REFERENCES webhooks(id) ON DELETE SET NULL,
  user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  last_error    TEXT,
  last_error_at TIMESTAMPTZ,
  installed_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v19: DNS. Cloudflare accounts connected by each client (or the platform) with an API token, and zones
-- managed either on Cloudflare or on the local authoritative DNS (PowerDNS). Records stay at the provider.
CREATE TABLE IF NOT EXISTS dns_accounts (
  id                SERIAL PRIMARY KEY,
  client_id         INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL CHECK (provider IN ('cloudflare')),
  label             TEXT NOT NULL,
  credentials_enc   TEXT NOT NULL,
  last_check_ok     BOOLEAN,
  last_check_detail TEXT,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS dns_zones (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  provider     TEXT NOT NULL CHECK (provider IN ('cloudflare','local')),
  account_id   INTEGER REFERENCES dns_accounts(id) ON DELETE CASCADE,
  name         TEXT NOT NULL UNIQUE,
  provider_ref TEXT NOT NULL,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((provider = 'cloudflare') = (account_id IS NOT NULL))
);
-- v20: several servers. The panel's own host is the "local" server (its agent answers on the unix socket);
-- other servers run navirack-agent in "join" mode: it calls the panel (outbound HTTPS only) with its own token.
CREATE TABLE IF NOT EXISTS servers (
  id                 SERIAL PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,
  is_local           BOOLEAN NOT NULL DEFAULT FALSE,
  orchestrator_ref   TEXT UNIQUE,
  destination_ref    TEXT,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','draining','disabled')),
  capacity_sites     INTEGER,
  capacity_memory_mb INTEGER,
  agent_token_hash   TEXT UNIQUE,
  agent_version      TEXT,
  agent_seen_at      TIMESTAMPTZ,
  agent_ip           TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS servers_one_local ON servers ((is_local)) WHERE is_local;
INSERT INTO servers (name, is_local) SELECT 'Serveur principal', TRUE WHERE NOT EXISTS (SELECT 1 FROM servers WHERE is_local);
ALTER TABLE environments ADD COLUMN IF NOT EXISTS server_id INTEGER REFERENCES servers(id) ON DELETE RESTRICT;
UPDATE environments SET server_id = (SELECT id FROM servers WHERE is_local) WHERE server_id IS NULL;
-- v20 (continued): Coolify one-click databases attached to an environment (Redis/Valkey, PostgreSQL).
CREATE TABLE IF NOT EXISTS coolify_services (
  id               SERIAL PRIMARY KEY,
  environment_id   INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL CHECK (kind IN ('redis','postgresql')),
  orchestrator_ref TEXT NOT NULL UNIQUE,
  env_var          TEXT NOT NULL,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment_id, kind)
);
-- v21: sign-in by e-mail code and passkeys: passwordless sign-in by e-mail code, passkeys (WebAuthn) and sign-in throttling.
-- One-time e-mail codes: only an HMAC of the code is kept; 10 minutes, single use, 5 attempts.
CREATE TABLE IF NOT EXISTS login_codes (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  ip          TEXT,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_codes_user ON login_codes (user_id, created_at);
-- Sign-in throttling counters (per address hash, per IP); rows older than a day are purged.
CREATE TABLE IF NOT EXISTS auth_throttle (
  id    BIGSERIAL PRIMARY KEY,
  kind  TEXT NOT NULL,
  key   TEXT NOT NULL,
  at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_throttle_lookup ON auth_throttle (kind, key, at);
CREATE INDEX IF NOT EXISTS auth_throttle_at ON auth_throttle (at);
-- Passkeys (WebAuthn credentials), several per user.
CREATE TABLE IF NOT EXISTS passkeys (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id  TEXT NOT NULL UNIQUE,
  public_key     TEXT NOT NULL,
  counter        BIGINT NOT NULL DEFAULT 0,
  transports     TEXT[] NOT NULL DEFAULT '{}',
  name           TEXT NOT NULL,
  device_type    TEXT,
  backed_up      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS passkeys_user ON passkeys (user_id);
-- WebAuthn challenges: kept server-side, short-lived, deleted when used.
CREATE TABLE IF NOT EXISTS webauthn_challenges (
  challenge   TEXT PRIMARY KEY,
  purpose     TEXT NOT NULL CHECK (purpose IN ('register','login','second_factor')),
  user_id     INTEGER REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v22: sites first. Automatic heavy operations wait while the server is busy (not_before).
ALTER TABLE operations ADD COLUMN IF NOT EXISTS not_before TIMESTAMPTZ;

-- v23: billing-system provisioning (WHMCS, later Blesta/HostBill). external_ref is the billing system's
-- service id, unique within one billing scope (the platform, or one reseller); terminated accounts keep their data
-- until purge_after, then only staff delete them. One-time sign-on links are stored hashed, valid 60 s, single use.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS external_ref TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS terminated_at TIMESTAMPTZ;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS purge_after TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS clients_external_ref ON clients ((COALESCE(parent_id, 0)), external_ref) WHERE external_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS sso_tokens (
  id          SERIAL PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  issued_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  issuer_ip   TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  used_ip     TEXT
);
CREATE INDEX IF NOT EXISTS sso_tokens_expires ON sso_tokens (expires_at);

-- v24: mailbox export / import jobs, autoresponder, filters and antispam per mailbox.
-- Settings of the panel-managed Sieve script (the script itself is rebuilt from them and pushed to the server).
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS autoresponder JSONB;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS filters JSONB NOT NULL DEFAULT '[]';
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS antispam JSONB;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS sieve_updated_at TIMESTAMPTZ;
-- Background mail jobs, one running at a time for the mail server. options never holds a secret: the IMAP
-- password of an import is in secret_enc (encrypted with the app key) only while the job is queued or running.
CREATE TABLE IF NOT EXISTS mail_jobs (
  id           SERIAL PRIMARY KEY,
  mailbox_id   INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  client_id    INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('export','import_imap','import_file')),
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  options      JSONB NOT NULL DEFAULT '{}',
  secret_enc   TEXT,
  progress     JSONB NOT NULL DEFAULT '{}',
  report       JSONB,
  error        TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at   TIMESTAMPTZ,
  heartbeat_at TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_jobs_queue ON mail_jobs (status, id);
CREATE INDEX IF NOT EXISTS mail_jobs_mailbox ON mail_jobs (mailbox_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS mail_jobs_one_running ON mail_jobs ((true)) WHERE status = 'running';
-- Files produced by an export: downloadable once, for 24 hours, then deleted from disk.
CREATE TABLE IF NOT EXISTS mail_export_files (
  id            SERIAL PRIMARY KEY,
  job_id        INTEGER NOT NULL REFERENCES mail_jobs(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('mail','attachments')),
  filename      TEXT NOT NULL,
  path          TEXT NOT NULL,
  size_bytes    BIGINT NOT NULL DEFAULT 0,
  expires_at    TIMESTAMPTZ NOT NULL,
  downloading   BOOLEAN NOT NULL DEFAULT FALSE,
  downloaded_at TIMESTAMPTZ,
  deleted_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_export_files_job ON mail_export_files (job_id);
-- Colour themes (themes/SPEC.md): installed by a superadmin, chosen by each user with a light, dark or system mode.
CREATE TABLE IF NOT EXISTS themes (
  id          SERIAL PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  author      TEXT,
  version     TEXT,
  description TEXT,
  source      JSONB NOT NULL,
  palettes    JSONB NOT NULL,
  is_default  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS themes_one_default ON themes ((true)) WHERE is_default;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ui_mode TEXT CHECK (ui_mode IN ('light','dark','system'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS ui_theme TEXT;

-- v26: API tokens suspended automatically after a burst of refusals (services/token-guard.ts)
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS suspended_reason TEXT;
-- v27: Cloudflare "Full (strict)": the address DNS records point to for each server (default: DNS_TARGET for the
-- panel's own host, the agent's address for the others), and the sites' own certificates (Cloudflare Origin CA),
-- one per site and Cloudflare zone. The key is encrypted with the panel's key; the agent of the site's server
-- holds a copy in its proxy, so that a reinstall or a move to another server can push them again.
ALTER TABLE servers ADD COLUMN IF NOT EXISTS public_ip TEXT;
CREATE TABLE IF NOT EXISTS environment_certs (
  id             SERIAL PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  zone_id        INTEGER REFERENCES dns_zones(id) ON DELETE SET NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('cloudflare_origin')),
  domains        JSONB NOT NULL,
  cert_pem       TEXT NOT NULL,
  key_enc        TEXT NOT NULL,
  provider_ref   TEXT,
  fingerprint    TEXT NOT NULL,
  not_after      TIMESTAMPTZ NOT NULL,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS environment_certs_env ON environment_certs (environment_id);
-- v28: the private module's id became "hosting" (was "hebergeurs"): move its settings and schema version keys.
INSERT INTO navirack_meta (key, value, updated_at)
  SELECT 'ext:hosting:' || substr(key, 16), value, updated_at FROM navirack_meta WHERE key LIKE 'ext:hebergeurs:%'
  ON CONFLICT (key) DO NOTHING;
DELETE FROM navirack_meta WHERE key LIKE 'ext:hebergeurs:%';
-- v29: several panel processes can share one database (cloud): mails are claimed with a short lease, so each
-- one is sent once; periodic jobs, cron runs and webhook deliveries are claimed by their own columns.
ALTER TABLE mail_outbox ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
-- v30: a secondary server can be installed from the panel over SSH (the key is used once, never stored);
-- the state and the last lines of the installation stay with the server.
ALTER TABLE servers ADD COLUMN IF NOT EXISTS install_status TEXT CHECK (install_status IN ('running','succeeded','failed'));
ALTER TABLE servers ADD COLUMN IF NOT EXISTS install_log TEXT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS install_host_key TEXT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS install_at TIMESTAMPTZ;
-- v30 (continued): root terminal of a server, relayed by its agent. What the terminal showed is kept
-- (gzip, first 4 MB) with who opened it, from where and for how long.
CREATE TABLE IF NOT EXISTS host_terminal_sessions (
  id                   TEXT PRIMARY KEY,
  server_id            INTEGER NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  user_id              INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ip                   TEXT,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','open','closed')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_at            TIMESTAMPTZ,
  closed_at            TIMESTAMPTZ,
  bytes_in             BIGINT NOT NULL DEFAULT 0,
  bytes_out            BIGINT NOT NULL DEFAULT 0,
  close_reason         TEXT,
  transcript           BYTEA,
  transcript_truncated BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS host_terminal_sessions_server ON host_terminal_sessions (server_id, created_at DESC);
-- v30 (continued): Let's Encrypt over DNS-01 (panel's own ACME client) beside Cloudflare Origin CA; one ACME account per directory.
-- The kinds allowed are given once, at the last version that added one: this file is replayed at each start, and a shorter
-- list would refuse the certificates already there.
CREATE TABLE IF NOT EXISTS acme_accounts (
  directory  TEXT PRIMARY KEY,
  key_enc    TEXT NOT NULL,
  kid        TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- v31: a certificate pasted by the user (with its key) for a site's domains, beside the automatic ones.
-- (constraint: v68)

-- v32: AI accesses (secure AI control): a personal token made for an agent, narrowed to a
-- risk level, permissions, clients, sites, production or not, addresses and a daily budget (lib/ai-policy.ts).
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'personal';
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS max_level INTEGER;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS permissions TEXT[];
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS client_ids INTEGER[];
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS site_ids INTEGER[];
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS non_production BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS allowed_ips TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS daily_budget INTEGER;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS seen_ips TEXT[] NOT NULL DEFAULT '{}';
-- AI agents are a plan option, off unless the plan includes it (new plans too).
ALTER TABLE plans ALTER COLUMN disabled_features SET DEFAULT '{ai_agents}';
-- v32 (continued): assistants (Claude, ChatGPT…) connect through OAuth 2.1 (routes/oauth.ts, cloud edition). A client
-- registers itself (RFC 7591) or is described by a metadata document at its client_id URL; the grant the user approves
-- becomes an AI access whose token is short-lived and renewed with a rotating refresh token.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id         TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  redirect_uris     TEXT[] NOT NULL,
  secret_hash       TEXT,
  metadata_url      BOOLEAN NOT NULL DEFAULT FALSE,
  created_ip        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  fetched_at        TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash         TEXT PRIMARY KEY,
  client_id         TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri      TEXT NOT NULL,
  code_challenge    TEXT NOT NULL,
  resource          TEXT,
  token_id          INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  expires_at        TIMESTAMPTZ NOT NULL,
  used_at           TIMESTAMPTZ
);
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS oauth_client_id TEXT REFERENCES oauth_clients(client_id) ON DELETE CASCADE;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS access_expires_at TIMESTAMPTZ;
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS refresh_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS api_tokens_refresh ON api_tokens (refresh_hash) WHERE refresh_hash IS NOT NULL;
-- v32 (continued): journal of AI activity, chained per user: each entry seals the previous one (hash of the previous
-- hash and of the entry), so that a removed or altered entry shows. prev_id is unique per user: two writers cannot fork it.
CREATE TABLE IF NOT EXISTS ai_journal (
  id          BIGSERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prev_id     BIGINT NOT NULL,
  at          TIMESTAMPTZ NOT NULL,
  action      TEXT NOT NULL,
  environment_id INTEGER,
  details     JSONB NOT NULL DEFAULT '{}',
  ip          TEXT,
  hash        TEXT NOT NULL,
  UNIQUE (user_id, prev_id)
);
CREATE INDEX IF NOT EXISTS ai_journal_user ON ai_journal (user_id, id DESC);
-- v33: the product is named Navirack everywhere. Defaults of new rows; the mail directory views have their new names
-- (navirack_mail_*). The former views are dropped at once where Stalwart was never connected (no gsm_mail_ro role);
-- otherwise "navirack mail-finish-rename" drops them once Stalwart reads the new ones.
ALTER TABLE mail_domains ALTER COLUMN dkim_selector SET DEFAULT 'navirack';
ALTER TABLE backup_targets ALTER COLUMN prefix SET DEFAULT 'navirack';
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gsm_mail_ro') THEN DROP VIEW IF EXISTS gsm_mail_accounts; DROP VIEW IF EXISTS gsm_mail_emails; DROP VIEW IF EXISTS gsm_mail_group_members; END IF; END $$;
-- Native engine references of sites set up before the rename (the agent moves their containers to the same names):
-- site container gsm-<slug> → navirack-<slug>, database gsmdb-<kind>-<slug> → navirackdb-<kind>-<slug> (also the host
-- in the variables that point at it), images gsm-site/… → navirack-site/…, client names gsm-<client> → navirack-<client>.
-- Kubernetes references (<namespace>/<name>) are left alone.
UPDATE environments SET orchestrator_ref = 'navirack-' || substr(orchestrator_ref, 5) WHERE orchestrator_ref ~ '^gsm-[a-z0-9][a-z0-9-]*$';
UPDATE coolify_services SET orchestrator_ref = 'navirackdb-' || substr(orchestrator_ref, 7) WHERE orchestrator_ref ~ '^gsmdb-(redis|postgresql)-[a-z0-9][a-z0-9-]*$';
UPDATE environments SET env_vars = replace(env_vars::text, '@gsmdb-', '@navirackdb-')::jsonb WHERE env_vars::text LIKE '%@gsmdb-%';
UPDATE deployments SET image_tag = 'navirack-site/' || substr(image_tag, 10) WHERE image_tag LIKE 'gsm-site/%';
UPDATE clients c SET orchestrator_ref = 'navirack-' || substr(c.orchestrator_ref, 5) WHERE c.orchestrator_ref ~ '^gsm-[a-z0-9][a-z0-9-]*$' AND NOT EXISTS (SELECT 1 FROM sites s JOIN environments e ON e.site_id = s.id WHERE s.client_id = c.id AND e.orchestrator_ref LIKE '%/%');
-- v34: one-time links to choose one's own password (first administrator after the installation, invitations).
-- Only the SHA-256 of the token is kept; a link works once and expires.
CREATE TABLE IF NOT EXISTS password_links (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,
  purpose     TEXT NOT NULL CHECK (purpose IN ('setup','invitation','reset')),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_links_user ON password_links (user_id);
-- v35: build from the project's own Dockerfile (instead of the pack's generated one) and deployment plans of AI agents.
ALTER TABLE environments ADD COLUMN IF NOT EXISTS build_mode TEXT NOT NULL DEFAULT 'pack';
ALTER TABLE environments ADD COLUMN IF NOT EXISTS dockerfile_path TEXT;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS app_port INTEGER;
-- A plan is computed without any effect, shown to the user, then applied once with its fingerprint (HMAC of its content).
CREATE TABLE IF NOT EXISTS ai_plans (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id     INTEGER REFERENCES api_tokens(id) ON DELETE SET NULL,
  fingerprint  TEXT NOT NULL,
  plan         JSONB NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  applied_at   TIMESTAMPTZ,
  result       JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_plans_user ON ai_plans (user_id, created_at DESC);
-- v36: monitoring settings per environment (check interval, failures before an alert, automatic update hour) and
-- notification channels per environment (e-mail, signed webhook, Slack, Discord, Google Sheets, Telegram), delivered
-- from an outbox filled by audit() like the webhooks.
ALTER TABLE environments ADD COLUMN IF NOT EXISTS uptime_interval_min INTEGER;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS uptime_fail_threshold INTEGER NOT NULL DEFAULT 2;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS uptime_last_check TIMESTAMPTZ;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS wp_auto_update_hour INTEGER;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS wp_auto_update_last TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS notification_channels (
  id              SERIAL PRIMARY KEY,
  environment_id  INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('email','webhook','slack','discord','google_sheets','telegram')),
  label           TEXT,
  target          TEXT NOT NULL,
  secret_enc      TEXT,
  events          TEXT[] NOT NULL,
  active          BOOLEAN NOT NULL DEFAULT true,
  last_status     TEXT,
  last_error      TEXT,
  last_at         TIMESTAMPTZ,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notification_channels_env ON notification_channels (environment_id);
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id          BIGSERIAL PRIMARY KEY,
  channel_id  INTEGER NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  event       TEXT NOT NULL,
  payload     JSONB NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued',
  attempts    INTEGER NOT NULL DEFAULT 0,
  error       TEXT,
  next_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notification_deliveries_queue ON notification_deliveries (status, next_at);
-- v37: database managers (Adminer, phpMyAdmin) opened from the panel. The session token is in the address
-- (/dbtools/<token>/), only its hash is kept; the tool's own cookies stay here, never in the browser.
CREATE TABLE IF NOT EXISTS db_tool_sessions (
  id              SERIAL PRIMARY KEY,
  token_hash      TEXT NOT NULL UNIQUE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  impersonator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- The panel session it was opened from: signing out (or its expiry) ends it too.
  panel_session_hash TEXT NOT NULL,
  environment_id  INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  tool            TEXT NOT NULL,
  cookies         JSONB NOT NULL DEFAULT '{}'::jsonb,
  theme           JSONB,
  ip              TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at       TIMESTAMPTZ,
  close_reason    TEXT
);
CREATE INDEX IF NOT EXISTS db_tool_sessions_open ON db_tool_sessions (tool, last_seen_at) WHERE closed_at IS NULL;
-- v38: services (catalogue applications, Docker images, compose files) run by the engine beside the sites, on one
-- server, in their own network. The template is kept as installed so a catalogue update never changes a running
-- service by surprise; the variable values (passwords, keys) are encrypted with APP_KEY.
CREATE TABLE IF NOT EXISTS service_instances (
  id           SERIAL PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  client_id    INTEGER NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
  server_id    INTEGER NOT NULL REFERENCES servers(id) ON DELETE RESTRICT,
  name         TEXT NOT NULL,
  source       TEXT NOT NULL CHECK (source IN ('catalog','image','compose')),
  template_id  TEXT,
  template     JSONB NOT NULL,
  values_enc   TEXT NOT NULL,
  domain       TEXT UNIQUE,
  status       TEXT NOT NULL DEFAULT 'deploying' CHECK (status IN ('deploying','running','stopped','failed','removed')),
  last_job     TEXT,
  last_error   TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_instances_client ON service_instances (client_id);
-- A site connected to a service over the private network: the alias it reaches the service by and the variables
-- written into the environment (removed with the connection).
CREATE TABLE IF NOT EXISTS service_connections (
  id             SERIAL PRIMARY KEY,
  instance_id    INTEGER NOT NULL REFERENCES service_instances(id) ON DELETE CASCADE,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  alias          TEXT NOT NULL,
  env_keys       JSONB NOT NULL DEFAULT '[]',
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (instance_id, environment_id)
);
-- v39: where a service lives, as in Coolify (team = client, project = site, environment, resource = service).
-- environment: private to one environment (only its network sees it); client: shared by the client's sites on
-- that server; server: open to every site of the server, created by the hosting team only (no client).
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'client';
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS environment_id INTEGER REFERENCES environments(id) ON DELETE SET NULL;
ALTER TABLE service_instances ALTER COLUMN client_id DROP NOT NULL;
ALTER TABLE service_instances DROP CONSTRAINT IF EXISTS service_instances_scope;
ALTER TABLE service_instances ADD CONSTRAINT service_instances_scope CHECK (scope IN ('environment','client','server'));
CREATE INDEX IF NOT EXISTS service_instances_env ON service_instances (environment_id);
-- v40: scheduled antivirus scan per environment. default: the platform's hours (Security page, at least one a
-- day); custom: the environment's own hours (at least one a day); off: no scheduled scan (scans by hand still work).
ALTER TABLE environments ADD COLUMN IF NOT EXISTS scan_mode TEXT NOT NULL DEFAULT 'default';
ALTER TABLE environments ADD COLUMN IF NOT EXISTS scan_hours INTEGER[];
ALTER TABLE environments DROP CONSTRAINT IF EXISTS environments_scan_mode;
ALTER TABLE environments ADD CONSTRAINT environments_scan_mode CHECK (scan_mode IN ('default','custom','off'));
-- v41: private customers. The hosting team still sees the account (name, plan, status, usage) and can suspend or
-- delete it, but never its sites, environments, services, mailboxes, files, logs or backups, and cannot sign in as
-- one of its users. Only an owner of the customer can turn it off again.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS private BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS private_since TIMESTAMPTZ;
-- Who added a team member (administrator or technician), for the team page.
ALTER TABLE users ADD COLUMN IF NOT EXISTS invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
-- v42: one person, two spaces. A customer's user can also belong to the hosting team (staff_role): a single account,
-- a single password and second factor, and a switch between the administration and the customer area. sessions.space
-- remembers the side a session is on (NULL: the team side when the user has a staff_role, otherwise the customer side).
ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_role TEXT;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_staff_role;
ALTER TABLE users ADD CONSTRAINT users_staff_role CHECK (staff_role IS NULL OR (staff_role IN ('superadmin','technician') AND role = 'client'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS space TEXT;
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_space;
ALTER TABLE sessions ADD CONSTRAINT sessions_space CHECK (space IS NULL OR space IN ('staff','client'));
-- v43: groundwork for high availability; nothing changes for anyone yet. A server can say where it is (region,
-- zone, provider, free labels), and where an environment runs becomes a list of placements (server + role) instead
-- of a single column. Today every environment has exactly one placement, the primary, mirrored from
-- environments.server_id, which stays the column the code writes until every reader goes through the placements
-- (migration in two steps: the column is only dropped one release after the last reader moved).
ALTER TABLE servers ADD COLUMN IF NOT EXISTS region TEXT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS zone TEXT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS provider TEXT;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS labels JSONB NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE IF NOT EXISTS environment_placements (
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  server_id      INTEGER NOT NULL REFERENCES servers(id) ON DELETE RESTRICT,
  role           TEXT NOT NULL DEFAULT 'primary' CHECK (role IN ('primary','replica','standby')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (environment_id, server_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS environment_placements_one_primary ON environment_placements (environment_id) WHERE role = 'primary';
CREATE INDEX IF NOT EXISTS environment_placements_server ON environment_placements (server_id);
-- Until every writer goes through setPrimaryPlacement, a write of environments.server_id (an older version after a
-- rollback, a manual fix) moves the primary placement with it. One line per statement: the migration splits on ";\n".
CREATE OR REPLACE FUNCTION navirack_sync_primary_placement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN DELETE FROM environment_placements WHERE environment_id = NEW.id AND role = 'primary' AND server_id <> NEW.server_id; INSERT INTO environment_placements (environment_id, server_id, role) VALUES (NEW.id, NEW.server_id, 'primary') ON CONFLICT (environment_id, server_id) DO UPDATE SET role = 'primary'; RETURN NULL; END $$;
DROP TRIGGER IF EXISTS environments_sync_primary_placement ON environments;
CREATE TRIGGER environments_sync_primary_placement AFTER INSERT OR UPDATE OF server_id ON environments FOR EACH ROW WHEN (NEW.server_id IS NOT NULL) EXECUTE FUNCTION navirack_sync_primary_placement();
INSERT INTO environment_placements (environment_id, server_id, role)
  SELECT e.id, e.server_id, 'primary' FROM environments e
   WHERE e.server_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM environment_placements p WHERE p.environment_id = e.id AND p.role = 'primary')
  ON CONFLICT DO NOTHING;
-- v44: still groundwork for high availability. A scheduled task records the server it ran on: with several servers it
-- runs on the primary only, once (the claim in runDueJobs and cron_runs_one_running already prevent a double run).
-- The high-availability module stays off until an administrator turns it on (navirack_meta key ha_enabled).
ALTER TABLE cron_runs ADD COLUMN IF NOT EXISTS server_id INTEGER REFERENCES servers(id) ON DELETE SET NULL;
-- v45: software model (docs/adr/0004-software-model.md). Software declared on a server, for the whole server, for one
-- client's applications or for one application, with its navirack-software.yaml definition (typed contract). Catalogue
-- runtimes that environments already use are listed beside these rows without being copied here. A declared row runs
-- nothing yet: installing goes through the agent in a later release.
CREATE TABLE IF NOT EXISTS software_installations (
  id             SERIAL PRIMARY KEY,
  server_id      INTEGER NOT NULL REFERENCES servers(id) ON DELETE RESTRICT,
  name           TEXT NOT NULL,
  version        TEXT NOT NULL,
  family         TEXT NOT NULL,
  scope          TEXT NOT NULL CHECK (scope IN ('server','client','app')),
  client_id      INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  environment_id INTEGER REFERENCES environments(id) ON DELETE CASCADE,
  definition     JSONB NOT NULL,
  status         TEXT NOT NULL DEFAULT 'declared' CHECK (status IN ('declared','installing','installed','failed','removing')),
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT software_installations_scope_owner CHECK ((scope = 'server' AND client_id IS NULL AND environment_id IS NULL) OR (scope = 'client' AND client_id IS NOT NULL AND environment_id IS NULL) OR (scope = 'app' AND environment_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS software_installations_unique ON software_installations (server_id, name, version, scope, COALESCE(client_id, 0), COALESCE(environment_id, 0));
CREATE INDEX IF NOT EXISTS software_installations_client ON software_installations (client_id);
-- v46: private Git repositories. An access is a deploy key (SSH, generated here, the public half shown once to add to
-- the repository) or an access token over HTTPS. It belongs to a client (their sites only) or to the team (client_id
-- NULL, staff only). Secrets are encrypted with the panel key; the host keys of an SSH host are stored with it and
-- checked at every fetch. A site points to the access it uses; an access in use cannot be removed.
CREATE TABLE IF NOT EXISTS git_credentials (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('ssh_key','https_token')),
  host         TEXT NOT NULL,
  port         INTEGER NOT NULL DEFAULT 22,
  username     TEXT,
  secret_enc   TEXT NOT NULL,
  public_key   TEXT,
  known_hosts  TEXT,
  fingerprints JSONB NOT NULL DEFAULT '[]'::jsonb,
  pinned       BOOLEAN NOT NULL DEFAULT false,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  CONSTRAINT git_credentials_ssh_hosts CHECK (kind <> 'ssh_key' OR (public_key IS NOT NULL AND known_hosts IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS git_credentials_client ON git_credentials (client_id);
ALTER TABLE environments ADD COLUMN IF NOT EXISTS git_credential_id INTEGER REFERENCES git_credentials(id) ON DELETE RESTRICT;
-- v47: more ways to build a site. build_mode image: run a ready-made image (source_image), nothing to build from code;
-- build_mode inline: a Dockerfile written in the panel (inline_dockerfile), with or without a Git repository as its
-- context. Both run without the pack's runtime user and keep /app/storage, like a project Dockerfile.
ALTER TABLE environments ADD COLUMN IF NOT EXISTS source_image TEXT;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS inline_dockerfile TEXT;
-- v48: private container registries. Credentials (user name + password or token, encrypted with the panel key) for
-- the images a build pulls: a ready-made image, or the FROM lines of a Dockerfile. Owned by a client or by the team
-- (client_id NULL); an environment uses at most one.
CREATE TABLE IF NOT EXISTS registry_credentials (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  host         TEXT NOT NULL,
  username     TEXT NOT NULL,
  secret_enc   TEXT NOT NULL,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS registry_credentials_client ON registry_credentials (client_id);
ALTER TABLE environments ADD COLUMN IF NOT EXISTS registry_credential_id INTEGER REFERENCES registry_credentials(id) ON DELETE RESTRICT;
-- v49: forge connections. An account on GitHub, GitLab, Gitea/Forgejo or Bitbucket reached with a personal access
-- token (encrypted): lists its repositories and, for a site made from one, adds the deploy key and push webhook.
-- Owned by a client or by the team (client_id NULL). environments.forge_connection_id / forge_repo remember where
-- the code comes from (webhook set up by the panel).
CREATE TABLE IF NOT EXISTS forge_connections (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  provider     TEXT NOT NULL CHECK (provider IN ('github','gitlab','gitea','bitbucket')),
  url          TEXT NOT NULL,
  account      TEXT NOT NULL,
  username     TEXT,
  token_enc    TEXT NOT NULL,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS forge_connections_client ON forge_connections (client_id);
ALTER TABLE environments ADD COLUMN IF NOT EXISTS forge_connection_id INTEGER REFERENCES forge_connections(id) ON DELETE SET NULL;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS forge_repo TEXT;
-- v50: deploy commands. release_command runs once in a throw-away container of the new image before traffic moves
-- (migrations…; a failure stops the deployment, the live version stays); post_deploy_command runs in the new container
-- once it serves (a failure is only reported).
ALTER TABLE environments ADD COLUMN IF NOT EXISTS release_command TEXT;
ALTER TABLE environments ADD COLUMN IF NOT EXISTS post_deploy_command TEXT;
-- v51: partial restores. A restore can put back the files only, the database only, or some tables of the database;
-- reverting it puts back the same part from the safety backup taken just before.
ALTER TABLE restores ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'all';
ALTER TABLE restores ADD COLUMN IF NOT EXISTS tables JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE restores DROP CONSTRAINT IF EXISTS restores_scope;
ALTER TABLE restores ADD CONSTRAINT restores_scope CHECK (scope IN ('all','files','database'));
-- v52: verified backups. added_bytes: what the backup really stored on its destination (restic keeps each piece of data
-- once, so backups after the first are incremental). verify_*: result of the last restore drill of that backup (restored
-- aside, every file checked, database dump imported into a scratch database). integrity_*: last `restic check` of a
-- destination, reading part of its data.
ALTER TABLE backups ADD COLUMN IF NOT EXISTS added_bytes BIGINT;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS verify_status TEXT;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS verify_detail JSONB;
ALTER TABLE backups DROP CONSTRAINT IF EXISTS backups_verify_status;
ALTER TABLE backups ADD CONSTRAINT backups_verify_status CHECK (verify_status IS NULL OR verify_status IN ('ok','failed'));
CREATE INDEX IF NOT EXISTS backups_verified ON backups (environment_id, verified_at);
ALTER TABLE backup_targets ADD COLUMN IF NOT EXISTS integrity_at TIMESTAMPTZ;
ALTER TABLE backup_targets ADD COLUMN IF NOT EXISTS integrity_ok BOOLEAN;
ALTER TABLE backup_targets ADD COLUMN IF NOT EXISTS integrity_detail TEXT;
-- v53: human approval of sensitive (N3) actions of AI agents, given in the panel with a passkey or a TOTP code and bound
-- to the exact request (fingerprint of method, path and body); secret values asked by an agent, typed by the owner.
CREATE TABLE IF NOT EXISTS ai_approvals (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id       INTEGER NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
  fingerprint    TEXT NOT NULL,
  method         TEXT NOT NULL,
  path           TEXT NOT NULL,
  route          TEXT,
  environment_id INTEGER REFERENCES environments(id) ON DELETE CASCADE,
  summary        JSONB NOT NULL DEFAULT '{}',
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','used')),
  factor         TEXT,
  decided_at     TIMESTAMPTZ,
  used_at        TIMESTAMPTZ,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_approvals_lookup ON ai_approvals (token_id, fingerprint, status);
CREATE INDEX IF NOT EXISTS ai_approvals_user ON ai_approvals (user_id, created_at DESC);
-- Until then, the access has read text written by third parties: its production changes need an approval (N2 → N3).
ALTER TABLE api_tokens ADD COLUMN IF NOT EXISTS tainted_until TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS ai_secret_requests (
  id             SERIAL PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_id       INTEGER REFERENCES api_tokens(id) ON DELETE SET NULL,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  names          TEXT[] NOT NULL,
  note           TEXT,
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- v54: running sites (plan 2.0, lane 2B). Per-site metrics gain network traffic (docker's counters, MiB since the
-- container started: the screens show the difference between two samples) and the detail per container; hourly
-- averages and peaks are kept 35 days for the 7-day and 30-day views. Each server sets how many builds run at
-- the same time and for how long at most, and when Docker's disk space is cleaned (dangling images, old build cache).
ALTER TABLE usage_samples ADD COLUMN IF NOT EXISTS net_rx_mb REAL;
ALTER TABLE usage_samples ADD COLUMN IF NOT EXISTS net_tx_mb REAL;
ALTER TABLE usage_samples ADD COLUMN IF NOT EXISTS containers JSONB;
CREATE TABLE IF NOT EXISTS usage_samples_hourly (
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  hour           TIMESTAMPTZ NOT NULL,
  cpu_avg        REAL NOT NULL,
  cpu_max        REAL NOT NULL,
  mem_avg        INTEGER NOT NULL,
  mem_max        INTEGER NOT NULL,
  disk_max       INTEGER NOT NULL,
  net_rx_mb      REAL NOT NULL DEFAULT 0,
  net_tx_mb      REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (environment_id, hour)
);
ALTER TABLE servers ADD COLUMN IF NOT EXISTS build_concurrency INTEGER NOT NULL DEFAULT 2;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS build_timeout_min INTEGER NOT NULL DEFAULT 45;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS cleanup_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS cleanup_disk_pct INTEGER NOT NULL DEFAULT 80;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS cleanup_build_cache_hours INTEGER NOT NULL DEFAULT 72;
ALTER TABLE servers ADD COLUMN IF NOT EXISTS last_cleanup JSONB;
-- v55: network security (plan 2.0, lane 2B). ip_bans: addresses refused by the panel and dropped by every server
-- (nftables set inet navirack_bans), banned by hand or after repeated failed sign-ins; until NULL = until lifted.
-- ip_failures: failed sign-ins per address and source, kept a day, counted over each source's window.
CREATE TABLE IF NOT EXISTS ip_bans (
  id          SERIAL PRIMARY KEY,
  ip          TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('panel','sftp','ssh','host-ssh','wordpress','manual')),
  reason      TEXT,
  hits        INTEGER NOT NULL DEFAULT 0,
  until       TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  lifted_at   TIMESTAMPTZ,
  lifted_by   INTEGER REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ip_bans_ip ON ip_bans (ip, created_at);
CREATE INDEX IF NOT EXISTS ip_bans_active ON ip_bans (lifted_at, until);
CREATE TABLE IF NOT EXISTS ip_failures (
  id      BIGSERIAL PRIMARY KEY,
  ip      TEXT NOT NULL,
  source  TEXT NOT NULL,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  count   INTEGER NOT NULL DEFAULT 1,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS ip_failures_ip ON ip_failures (ip, source, at);
CREATE INDEX IF NOT EXISTS audit_login_ip ON audit_events (ip, at) WHERE action = 'auth.login';
-- v56: scheduled panel backups (plan 2.0, lane 2B, lot 3). A platform backup can hold the panel only (database and
-- secrets, a few MB, every night by default) or the panel and every site (by hand, as before).
ALTER TABLE platform_backups ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'all';
ALTER TABLE platform_backups DROP CONSTRAINT IF EXISTS platform_backups_scope;
ALTER TABLE platform_backups ADD CONSTRAINT platform_backups_scope CHECK (scope IN ('all','panel'));
ALTER TABLE platform_backups ADD COLUMN IF NOT EXISTS scheduled BOOLEAN NOT NULL DEFAULT FALSE;
-- v57: sub-accounts and traced support access (plan 2.0, lane 2C, lot 1). A customer's collaborator gets a role
-- preset (read, deploy, files, mail, developer or custom); all_sites: their rights apply to every site of the
-- customer, present and future (site_permissions stays the only place rights are read from, rows are written for each
-- site). mail_access: manages the customer's mail domains and mailboxes. A support session (« sign in as ») carries
-- the reason given by the team member and may be read-only; the customer sees each one in their profile.
ALTER TABLE users ADD COLUMN IF NOT EXISTS member_preset TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS all_sites BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS all_sites_permissions JSONB NOT NULL DEFAULT '[]';
ALTER TABLE users ADD COLUMN IF NOT EXISTS mail_access BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS impersonation_reason TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS impersonation_read_only BOOLEAN NOT NULL DEFAULT FALSE;
-- v58: simple or full view per person (plan 2.0, lane 2C, lot 2), users.view_mode. NULL: the default of the role (simple for a
-- customer, full for the team). Help links and custom buttons live in navirack_meta « panel-links ».
-- (users.ui_mode is the light/dark appearance, v32.)
ALTER TABLE users ADD COLUMN IF NOT EXISTS view_mode TEXT;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_view_mode;
ALTER TABLE users ADD CONSTRAINT users_view_mode CHECK (view_mode IS NULL OR view_mode IN ('simple','full'));
-- A reseller's own help links and buttons (hosting providers module), same shape as « panel-links ».
ALTER TABLE brandings ADD COLUMN IF NOT EXISTS links JSONB;
-- v59: own profile. email_changes: the new address someone asked for, applied once the code sent to it is entered (one
-- pending change per user, 5 attempts, 15 minutes). notification_prefs.in_app: the panel's bell, next to e-mail.
-- mail_outbox.client_id: whose branding a mail carries when its address belongs to no user (yet, or any more).
CREATE TABLE IF NOT EXISTS email_changes (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  new_email   TEXT NOT NULL,
  code_hash   TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE notification_prefs ADD COLUMN IF NOT EXISTS in_app BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE mail_outbox ADD COLUMN IF NOT EXISTS client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL;
-- v60: automatic backups of one environment switched off (its hours are kept for the day they come back). The general
-- switch and the platform hours live in navirack_meta « backup-policy ».
ALTER TABLE environments ADD COLUMN IF NOT EXISTS backup_off BOOLEAN NOT NULL DEFAULT FALSE;
-- v62: mail moved from a cPanel account (its backup, sent by hand or made and fetched through the cPanel link). One row
-- per backup: what it holds (analysis), what the team chose (plan: customer and mailboxes per domain), the outcome.
-- secret_enc: the cPanel access until the backup is fetched, then the password hashes of its mailboxes; wiped with the file.
CREATE TABLE IF NOT EXISTS mail_migrations (
  id           SERIAL PRIMARY KEY,
  source       TEXT NOT NULL CHECK (source IN ('upload','cpanel')),
  label        TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('uploading','queued','running','ready','done','failed','cancelled')),
  phase        TEXT NOT NULL CHECK (phase IN ('fetch','analyse','import')),
  options      JSONB NOT NULL DEFAULT '{}',
  secret_enc   TEXT,
  file         TEXT,
  size_bytes   BIGINT NOT NULL DEFAULT 0,
  analysis     JSONB,
  plan         JSONB,
  progress     JSONB NOT NULL DEFAULT '{}',
  report       JSONB,
  error        TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at TIMESTAMPTZ,
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_migrations_queue ON mail_migrations (status, id);
CREATE UNIQUE INDEX IF NOT EXISTS mail_migrations_one_running ON mail_migrations ((true)) WHERE status = 'running';

-- v63: backups of the hosted mailboxes, apart from those of the sites (services/mail-backup.ts, docs/adr/0020).
-- mail_archives: one per mailbox saved. It outlives the mailbox (mailbox_id NULL once deleted): its messages can still be
-- brought back until the retention of deleted mailboxes is over. settings: what recreates the mailbox (name, quota, rules…).
CREATE TABLE IF NOT EXISTS mail_archives (
  id           SERIAL PRIMARY KEY,
  client_id    INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  mailbox_id   INTEGER UNIQUE REFERENCES mailboxes(id) ON DELETE SET NULL,
  address      TEXT NOT NULL,
  settings     JSONB NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- When the panel noticed that the mailbox was gone.
  deleted_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_archives_client ON mail_archives (client_id, address);
CREATE TABLE IF NOT EXISTS mail_backups (
  id           SERIAL PRIMARY KEY,
  archive_id   INTEGER NOT NULL REFERENCES mail_archives(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL DEFAULT 'scheduled' CHECK (kind IN ('scheduled','manual')),
  status       TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','expired')),
  target_id    INTEGER REFERENCES backup_targets(id) ON DELETE SET NULL,
  snapshot_ref TEXT,
  -- Folders at that time: [{path, delimiter, specialUse, messages, bytes}].
  folders      JSONB NOT NULL DEFAULT '[]',
  messages     INTEGER NOT NULL DEFAULT 0,
  size_bytes   BIGINT NOT NULL DEFAULT 0,
  added_bytes  BIGINT,
  -- Messages the mail server listed but could not deliver.
  unread       INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_backups_archive ON mail_backups (archive_id, id DESC);
-- Index of the messages saved. A message is in every successful backup from first_backup to last_backup (NULL: still in
-- the mailbox at the latest one). hash: SHA-256 of the message, also the name of its file in the backup.
CREATE TABLE IF NOT EXISTS mail_backup_items (
  id           BIGSERIAL PRIMARY KEY,
  archive_id   INTEGER NOT NULL REFERENCES mail_archives(id) ON DELETE CASCADE,
  folder       TEXT NOT NULL,
  uid          BIGINT NOT NULL,
  uid_validity TEXT NOT NULL,
  hash         TEXT NOT NULL,
  size_bytes   BIGINT NOT NULL,
  flags        JSONB NOT NULL DEFAULT '[]',
  received_at  TIMESTAMPTZ NOT NULL,
  message_id   TEXT,
  subject      TEXT NOT NULL DEFAULT '',
  sender       TEXT NOT NULL DEFAULT '',
  recipients   TEXT NOT NULL DEFAULT '',
  attachments  BOOLEAN NOT NULL DEFAULT FALSE,
  first_backup INTEGER NOT NULL,
  last_backup  INTEGER,
  -- Put back in the mailbox since the latest backup (which will find it there).
  restored_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_backup_items_list ON mail_backup_items (archive_id, received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS mail_backup_items_hash ON mail_backup_items (archive_id, hash);
ALTER TABLE mail_jobs DROP CONSTRAINT IF EXISTS mail_jobs_kind_check;
ALTER TABLE mail_jobs ADD CONSTRAINT mail_jobs_kind_check CHECK (kind IN ('export','import_imap','import_file','backup','restore','move'));
-- Hours of one customer's mailboxes (NULL: the platform schedule), or no automatic backup at all.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS mail_backup_hours INTEGER[];
ALTER TABLE clients ADD COLUMN IF NOT EXISTS mail_backup_off BOOLEAN NOT NULL DEFAULT FALSE;

-- v64: where the response time of a check went (name, connection, encryption, wait for the page), in ms
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS dns_ms INTEGER;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS connect_ms INTEGER;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS tls_ms INTEGER;
ALTER TABLE uptime_checks ADD COLUMN IF NOT EXISTS wait_ms INTEGER;

-- v65: lists of one environment, newest first, and lookups that read whole tables until now.
CREATE INDEX IF NOT EXISTS operations_env ON operations (environment_id, id);
CREATE INDEX IF NOT EXISTS backups_env ON backups (environment_id, id);
CREATE INDEX IF NOT EXISTS access_sessions_env ON access_sessions (environment_id, id);
CREATE INDEX IF NOT EXISTS environments_ref ON environments (orchestrator_ref);
CREATE INDEX IF NOT EXISTS users_client ON users (client_id);
CREATE INDEX IF NOT EXISTS users_email_lower ON users (lower(email));
CREATE INDEX IF NOT EXISTS mail_outbox_queue ON mail_outbox (id) WHERE status = 'queued';
-- Measurements arrive in time order: a few kilobytes of BRIN index are enough to find the old ones to purge.
CREATE INDEX IF NOT EXISTS uptime_checks_at ON uptime_checks USING brin (at);
CREATE INDEX IF NOT EXISTS usage_samples_at ON usage_samples USING brin (at);

-- v67: moving sites from one Navirack server to another (services/server-move.ts)
-- Old server: codes given to a new server. The secret never crosses the network; the first server to use a code is the only one.
CREATE TABLE IF NOT EXISTS move_codes (
  id           SERIAL PRIMARY KEY,
  code_id      TEXT NOT NULL UNIQUE,
  secret_enc   TEXT NOT NULL,
  peer_hash    TEXT,
  peer_name    TEXT,
  peer_at      TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  last_ip      TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- New server: the servers sites are taken from.
CREATE TABLE IF NOT EXISTS moves (
  id           SERIAL PRIMARY KEY,
  url          TEXT NOT NULL,
  code_id      TEXT NOT NULL,
  secret_enc   TEXT,                          -- NULL once closed
  peer_enc     TEXT,
  source       TEXT NOT NULL,                 -- identity of the old installation
  name         TEXT NOT NULL,
  version      TEXT NOT NULL,
  inventory    JSONB NOT NULL DEFAULT '{}',
  inventory_at TIMESTAMPTZ,
  closed_at    TIMESTAMPTZ,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS move_items (
  id             SERIAL PRIMARY KEY,
  move_id        INTEGER NOT NULL REFERENCES moves(id) ON DELETE CASCADE,
  remote_env     INTEGER NOT NULL,
  label          TEXT NOT NULL,
  environment_id INTEGER REFERENCES environments(id) ON DELETE SET NULL,
  status         TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','waiting','copied','failed','cancelled')),
  -- What is held back until the switch (domains, scheduled tasks, mail…), as it was on the old server.
  held           JSONB NOT NULL DEFAULT '{}',
  report         JSONB NOT NULL DEFAULT '{}',
  state          JSONB NOT NULL DEFAULT '{}', -- where the copy is at
  tries          INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  copied_at      TIMESTAMPTZ,
  UNIQUE (move_id, remote_env)
);
-- What was already created here for an object of the old installation: a second move finds it again.
CREATE TABLE IF NOT EXISTS move_links (
  source    TEXT NOT NULL,
  kind      TEXT NOT NULL,
  remote_id INTEGER NOT NULL,
  local_id  INTEGER NOT NULL,
  PRIMARY KEY (source, kind, remote_id)
);

-- v68: where a database manager is offered: one site, one customer, or the whole server ("server": only the
-- accounts chosen in the setting db_tools, none at first). client_access: the customer may open it too.
CREATE TABLE IF NOT EXISTS db_tool_grants (
  id            SERIAL PRIMARY KEY,
  tool          TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('site','client','server')),
  site_id       INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  client_id     INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  client_access BOOLEAN NOT NULL DEFAULT FALSE,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((scope='site') = (site_id IS NOT NULL) AND (scope='client') = (client_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS db_tool_grants_target ON db_tool_grants (tool, scope, COALESCE(site_id, 0), COALESCE(client_id, 0));

-- v69: files sent from a browser for an import, in pieces (services/uploads.ts). The file is on the server of the site;
-- the row says what is expected and what arrived.
CREATE TABLE IF NOT EXISTS site_uploads (
  id             TEXT PRIMARY KEY,
  environment_id INTEGER NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  purpose        TEXT NOT NULL,
  filename       TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL,
  received       BIGINT NOT NULL DEFAULT 0,
  modified_ms    BIGINT NOT NULL,
  created_by     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment_id, purpose)
);

-- v70: the database alone, for a site already here (services/db-import.ts). The uses of an upload are checked by the panel.
ALTER TABLE site_uploads DROP CONSTRAINT IF EXISTS site_uploads_purpose_check;

-- v71: the switch of a moved site (services/server-switch.ts)
-- Where a site is at between two servers: closing or relay on the old one (nothing runs there any more), here on the new one.
ALTER TABLE environments ADD COLUMN IF NOT EXISTS moved JSONB;
ALTER TABLE move_items ADD COLUMN IF NOT EXISTS switched_at TIMESTAMPTZ;
ALTER TABLE move_items DROP CONSTRAINT IF EXISTS move_items_status_check;
ALTER TABLE move_items ADD CONSTRAINT move_items_status_check CHECK (status IN ('queued','running','waiting','copied','failed','cancelled','switching','switched'));
ALTER TABLE environment_certs DROP CONSTRAINT IF EXISTS environment_certs_kind_check;
ALTER TABLE environment_certs ADD CONSTRAINT environment_certs_kind_check CHECK (kind IN ('cloudflare_origin','letsencrypt','manual','moved'));

-- v72: server: only the customer accounts chosen by the hosting team (shared_clients) see it, none at first.
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS shared_clients INTEGER[] NOT NULL DEFAULT '{}';
-- Stopped with its suspended customer, started again with it.
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS suspended BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS disk_mb INTEGER;
-- Every address its containers may still answer on: a new one is added before they are recreated, the former ones
-- only go once that succeeded. Nobody else can take them meanwhile.
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS held_domains TEXT[] NOT NULL DEFAULT '{}';
-- The site is redeployed with its new variables once the service runs.
ALTER TABLE service_connections ADD COLUMN IF NOT EXISTS pending_redeploy BOOLEAN NOT NULL DEFAULT FALSE;
-- Fingerprint of each value written into the site: one changed by hand since is not removed with the connection.
ALTER TABLE service_connections ADD COLUMN IF NOT EXISTS env_sums JSONB NOT NULL DEFAULT '{}';
-- What the services a customer adds may use altogether (the hosting team is not limited).
ALTER TABLE plans ADD COLUMN IF NOT EXISTS services_max INTEGER NOT NULL DEFAULT 10;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS services_cpu DOUBLE PRECISION NOT NULL DEFAULT 2;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS services_memory_mb INTEGER NOT NULL DEFAULT 2048;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS services_disk_mb INTEGER NOT NULL DEFAULT 10240;

-- v73: mail the server sends itself, without a provider (services/mail-direct.ts).
-- One signing key per domain and customer (client_id NULL: the panel's own sender). A key is never handed to another
-- customer: its record in DNS is what proves who may send for the domain. Mailboxes hosted here use the key of mail_domains.
CREATE TABLE IF NOT EXISTS mail_signing_keys (
  id               SERIAL PRIMARY KEY,
  domain           TEXT NOT NULL,
  client_id        INTEGER REFERENCES clients(id) ON DELETE CASCADE,
  dkim_selector    TEXT NOT NULL,
  dkim_public      TEXT NOT NULL,
  dkim_private_enc TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS mail_signing_keys_owner ON mail_signing_keys (domain, COALESCE(client_id, 0));
-- environment_id NULL: the panel's mail. size_bytes: announced, then real. stored: its content is still in
-- mail_queue_chunks (removed as soon as every recipient has an outcome). expires_at: given up after that.
CREATE TABLE IF NOT EXISTS mail_queue (
  id             BIGSERIAL PRIMARY KEY,
  environment_id INTEGER REFERENCES environments(id) ON DELETE CASCADE,
  mail_log_id    BIGINT REFERENCES mail_log(id) ON DELETE SET NULL,
  sender         TEXT NOT NULL,
  sign_as        TEXT NOT NULL,
  secure         BOOLEAN NOT NULL DEFAULT FALSE,
  size_bytes     BIGINT NOT NULL DEFAULT 0,
  chunks         INTEGER NOT NULL DEFAULT 0,
  eight_bit      BOOLEAN NOT NULL DEFAULT FALSE,
  stored         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  filled_at      TIMESTAMPTZ,
  expires_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_queue_log ON mail_queue (mail_log_id);
CREATE INDEX IF NOT EXISTS mail_queue_stored ON mail_queue (environment_id) WHERE stored;
-- The signed message, in pieces: a large one never has to be whole in memory. Left out of the panel's backups.
CREATE TABLE IF NOT EXISTS mail_queue_chunks (
  queue_id BIGINT NOT NULL REFERENCES mail_queue(id) ON DELETE CASCADE,
  seq      INTEGER NOT NULL,
  data     BYTEA NOT NULL,
  PRIMARY KEY (queue_id, seq)
);
-- leased_until: a delivery is at work.
CREATE TABLE IF NOT EXISTS mail_queue_recipients (
  id           BIGSERIAL PRIMARY KEY,
  queue_id     BIGINT NOT NULL REFERENCES mail_queue(id) ON DELETE CASCADE,
  address      TEXT NOT NULL,
  domain       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','queued','sent','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  leased_until TIMESTAMPTZ,
  error        TEXT,
  server       TEXT,
  done_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS mail_queue_recipients_queue ON mail_queue_recipients (queue_id, domain);
CREATE INDEX IF NOT EXISTS mail_queue_recipients_due ON mail_queue_recipients (next_at) WHERE status = 'queued';

-- v74: mail domains brought from another server (services/server-move-mail.ts): copied a first time, then followed until the
-- DNS leads here.
CREATE TABLE IF NOT EXISTS move_mails (
  id              SERIAL PRIMARY KEY,
  move_id         INTEGER NOT NULL REFERENCES moves(id) ON DELETE CASCADE,
  remote_id       INTEGER NOT NULL,              -- the mail domain on the old server
  domain          TEXT NOT NULL,
  mail_domain_id  INTEGER REFERENCES mail_domains(id) ON DELETE SET NULL,
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','copying','following','waiting','done','failed','cancelled')),
  next_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  tries           INTEGER NOT NULL DEFAULT 0,
  box_tries       INTEGER NOT NULL DEFAULT 0,    -- looks in a row where one of its mailboxes did not go on
  asked           BOOLEAN NOT NULL DEFAULT TRUE, -- somebody asked for it, and it was not prepared since
  starts          INTEGER NOT NULL DEFAULT 0,    -- times it was started: a step begun before the last one gives up
  first_copied_at TIMESTAMPTZ,
  last_pass_at    TIMESTAMPTZ,
  mx_since        TIMESTAMPTZ,                   -- since when incoming mail is seen to come here
  closing         BOOLEAN NOT NULL DEFAULT FALSE, -- the look under way is the last one
  settled         JSONB NOT NULL DEFAULT '{}',   -- aliases and catch-all as last written here, and what was said once
  notes           JSONB NOT NULL DEFAULT '[]',
  error           TEXT,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (move_id, remote_id)
);
CREATE TABLE IF NOT EXISTS move_mailboxes (
  move_mail_id INTEGER NOT NULL REFERENCES move_mails(id) ON DELETE CASCADE,
  mailbox_id   INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  remote_id    INTEGER NOT NULL,
  seen         TEXT,                              -- settings as last read on the old server; NULL: here before
  unsent       BOOLEAN NOT NULL DEFAULT FALSE,    -- its settings here still have to be taken by the mail server
  held_password TEXT,                             -- suspended on the old server: open here only until its first copy, then with this hash
  copied_at    TIMESTAMPTZ,
  looked_at    TIMESTAMPTZ,
  folders      JSONB NOT NULL DEFAULT '{}',       -- how far each folder of the old mailbox was copied
  messages     INTEGER NOT NULL DEFAULT 0,
  bytes        BIGINT NOT NULL DEFAULT 0,
  errors       JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY (move_mail_id, mailbox_id)
);
ALTER TABLE move_mails ADD COLUMN IF NOT EXISTS starts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE move_mailboxes ADD COLUMN IF NOT EXISTS unsent BOOLEAN NOT NULL DEFAULT FALSE;

-- v75: catalogue applications brought from another server (services/server-move-apps.ts).
-- Where an application is at between two servers, like environments.moved; copy: here, not in service yet.
ALTER TABLE service_instances ADD COLUMN IF NOT EXISTS moved JSONB;
-- Sites and the applications they use, switched (or given back) together.
CREATE TABLE IF NOT EXISTS move_groups (
  id         SERIAL PRIMARY KEY,
  move_id    INTEGER NOT NULL REFERENCES moves(id) ON DELETE CASCADE,
  back       BOOLEAN NOT NULL DEFAULT FALSE, -- all of it goes back to the old server
  asked      BOOLEAN NOT NULL DEFAULT FALSE, -- because somebody asked for it
  reason     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE move_items ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES move_groups(id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS move_services (
  id          SERIAL PRIMARY KEY,
  move_id     INTEGER NOT NULL REFERENCES moves(id) ON DELETE CASCADE,
  remote_id   INTEGER NOT NULL,              -- the application on the old server
  label       TEXT NOT NULL,
  instance_id INTEGER REFERENCES service_instances(id) ON DELETE SET NULL,
  group_id    INTEGER REFERENCES move_groups(id) ON DELETE SET NULL,
  status      TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','copying','waiting','copied','failed','cancelled','switching','switched')),
  next_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  tries       INTEGER NOT NULL DEFAULT 0,
  state       JSONB NOT NULL DEFAULT '{}',   -- where the copy or the switch is at
  progress    JSONB,
  report      JSONB NOT NULL DEFAULT '{}',
  error       TEXT,
  copied_at   TIMESTAMPTZ,
  switched_at TIMESTAMPTZ,
  created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (move_id, remote_id)
);

-- v76: customers brought from another server without a site of theirs, and the platform's brand: what there was to say about
-- each ({clients: {<id there>: {notes, error}}, platform: {at, notes}}). docs/adr/0028.
ALTER TABLE moves ADD COLUMN IF NOT EXISTS brought JSONB NOT NULL DEFAULT '{}';

-- v77: backups deleted by hand (services/backup-deletion.ts, docs/adr/0030). A request names the exact copies; it is
-- confirmed within 15 minutes, by a code sent by e-mail (its hash is kept) or by the second factor of the person.
CREATE TABLE IF NOT EXISTS backup_deletions (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  items        JSONB NOT NULL,             -- {sites: [ids], mail: [ids], platform: [ids]}
  code_hash    TEXT,
  code_sent_at TIMESTAMPTZ,
  attempts     INTEGER NOT NULL DEFAULT 0, -- wrong e-mail codes
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ
);
-- Deleted by hand: the row stays, as a trace and so that the schedules do not take the copy as never made.
ALTER TABLE backups ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE mail_backups ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE platform_backups ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
-- When an administrator was added, promoted or enabled again (NULL: before this column). For a day, they delete no backup.
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_since TIMESTAMPTZ;
-- Domains whose mail or DNS this panel held until then, whatever removed them (cascades included): who could still change
-- where their mail goes just before is not trusted at once (routes/backup-deletions.ts).
CREATE TABLE IF NOT EXISTS released_domains (
  name        TEXT PRIMARY KEY,
  released_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION navirack_release_domain() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.released_domains (name) VALUES (lower(CASE TG_TABLE_NAME WHEN 'dns_zones' THEN to_jsonb(OLD)->>'name' ELSE to_jsonb(OLD)->>'domain' END)) ON CONFLICT (name) DO UPDATE SET released_at=now(); RETURN NULL; END $$;
CREATE OR REPLACE TRIGGER release_dns_zone AFTER DELETE ON dns_zones FOR EACH ROW EXECUTE FUNCTION navirack_release_domain();
CREATE OR REPLACE TRIGGER release_mail_domain AFTER DELETE ON mail_domains FOR EACH ROW EXECUTE FUNCTION navirack_release_domain();
