-- AI Core durable run storage. Additive migration; does not alter existing NEXUS tables.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS ai_jobs (
  job_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','paused','completed','failed','cancelled','uncertain')),
  goal TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  result_json TEXT,
  pending_approval INTEGER NOT NULL DEFAULT 0 CHECK (pending_approval IN (0,1)),
  error_code TEXT,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 2 CHECK (max_attempts BETWEEN 1 AND 3),
  lease_generation INTEGER NOT NULL DEFAULT 0 CHECK (lease_generation >= 0),
  fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_tenant_actor_status
  ON ai_jobs(tenant_id, actor_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_recovery
  ON ai_jobs(status, updated_at ASC);

CREATE TABLE IF NOT EXISTS ai_job_steps (
  job_id TEXT NOT NULL REFERENCES ai_jobs(job_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','paused','completed','failed','skipped','uncertain')),
  attempts INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  result_json TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(job_id, step_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_job_steps_tenant_job
  ON ai_job_steps(tenant_id, actor_id, job_id, ordinal);

CREATE TABLE IF NOT EXISTS ai_job_events (
  event_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES ai_jobs(job_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  job_version INTEGER NOT NULL,
  fencing_token INTEGER NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_job_events_tenant_job
  ON ai_job_events(tenant_id, actor_id, job_id, created_at, event_id);

CREATE TABLE IF NOT EXISTS ai_job_leases (
  job_id TEXT PRIMARY KEY REFERENCES ai_jobs(job_id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  fencing_token INTEGER NOT NULL CHECK (fencing_token >= 1),
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_ai_job_leases_expiry ON ai_job_leases(expires_at);

CREATE TABLE IF NOT EXISTS ai_idempotency (
  tenant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES ai_jobs(job_id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id, actor_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_ai_idempotency_job ON ai_idempotency(job_id);

CREATE TABLE IF NOT EXISTS ai_storage_metadata (
  metadata_key TEXT PRIMARY KEY,
  metadata_value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO ai_storage_metadata(metadata_key, metadata_value, version, updated_at)
VALUES ('schema_version', '1', 1, unixepoch() * 1000);

-- Keep the authoritative job fencing generation synchronized in the same SQLite statement
-- that acquires/replaces a lease. Trigger failures roll back the lease write itself.
CREATE TRIGGER IF NOT EXISTS trg_ai_lease_insert_sync
AFTER INSERT ON ai_job_leases
BEGIN
  UPDATE ai_jobs
  SET lease_generation = NEW.generation,
      fencing_token = NEW.fencing_token,
      version = version + 1,
      updated_at = NEW.acquired_at
  WHERE job_id = NEW.job_id
    AND tenant_id = NEW.tenant_id
    AND actor_id = NEW.actor_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_ai_lease_update_sync
AFTER UPDATE OF generation, fencing_token, worker_id, acquired_at ON ai_job_leases
BEGIN
  UPDATE ai_jobs
  SET lease_generation = NEW.generation,
      fencing_token = NEW.fencing_token,
      version = version + 1,
      updated_at = NEW.acquired_at
  WHERE job_id = NEW.job_id
    AND tenant_id = NEW.tenant_id
    AND actor_id = NEW.actor_id;
END;
