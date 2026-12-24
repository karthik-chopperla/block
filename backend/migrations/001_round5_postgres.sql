CREATE TABLE IF NOT EXISTS lawyer_applications (
  id UUID PRIMARY KEY,
  full_name VARCHAR(100) NOT NULL,
  email VARCHAR(254) NOT NULL,
  wallet_address CHAR(42) NOT NULL,
  bar_license_number VARCHAR(100) NOT NULL,
  jurisdiction VARCHAR(150) NOT NULL,
  reason VARCHAR(1000) NOT NULL DEFAULT '',
  status VARCHAR(10) NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  reject_reason VARCHAR(1000),
  submitted_at TIMESTAMPTZ NOT NULL,
  resolved_at TIMESTAMPTZ
);

ALTER TABLE lawyer_applications
  DROP CONSTRAINT IF EXISTS lawyer_applications_status_check;

ALTER TABLE lawyer_applications
  ADD CONSTRAINT lawyer_applications_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'revoked'));

CREATE UNIQUE INDEX IF NOT EXISTS lawyer_applications_active_wallet_uq
  ON lawyer_applications (lower(wallet_address))
  WHERE status IN ('pending', 'approved');

CREATE TABLE IF NOT EXISTS lawyer_application_decisions (
  id BIGSERIAL PRIMARY KEY,
  application_id UUID NOT NULL REFERENCES lawyer_applications(id),
  actor_wallet CHAR(42) NOT NULL,
  previous_status VARCHAR(10) NOT NULL CHECK (previous_status IN ('pending', 'approved', 'rejected')),
  new_status VARCHAR(10) NOT NULL CHECK (new_status IN ('approved', 'rejected', 'revoked')),
  reason VARCHAR(1000),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE lawyer_application_decisions
  DROP CONSTRAINT IF EXISTS lawyer_application_decisions_new_status_check;

ALTER TABLE lawyer_application_decisions
  ADD CONSTRAINT lawyer_application_decisions_new_status_check
  CHECK (new_status IN ('approved', 'rejected', 'revoked'));

CREATE INDEX IF NOT EXISTS lawyer_application_decisions_application_idx
  ON lawyer_application_decisions (application_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash CHAR(64) PRIMARY KEY,
  wallet_address CHAR(42) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS auth_sessions_wallet_idx
  ON auth_sessions (lower(wallet_address));

CREATE INDEX IF NOT EXISTS auth_sessions_expiry_idx
  ON auth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY,
  storage_filename VARCHAR(255) NOT NULL UNIQUE,
  application_id VARCHAR(255),
  property_id VARCHAR(255),
  owner_wallet CHAR(42) NOT NULL,
  uploader_wallet CHAR(42) NOT NULL,
  content_hash CHAR(66) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  size_bytes BIGINT NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS documents_owner_wallet_idx
  ON documents (lower(owner_wallet));

CREATE INDEX IF NOT EXISTS documents_application_id_idx
  ON documents (application_id);

CREATE INDEX IF NOT EXISTS documents_property_id_idx
  ON documents (property_id);

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS category VARCHAR(32) NOT NULL DEFAULT 'other';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS lifecycle_status VARCHAR(24) NOT NULL DEFAULT 'active';

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS integrity_verified_at TIMESTAMPTZ;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS archive_reason VARCHAR(1000);

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS documents_category_check;

ALTER TABLE documents
  ADD CONSTRAINT documents_category_check
  CHECK (category IN ('property_record', 'identity', 'survey', 'legal_opinion', 'other'));

ALTER TABLE documents
  DROP CONSTRAINT IF EXISTS documents_lifecycle_status_check;

ALTER TABLE documents
  ADD CONSTRAINT documents_lifecycle_status_check
  CHECK (lifecycle_status IN (
    'uploading', 'active', 'archived', 'upload_failed', 'missing', 'integrity_failed'
  ));

CREATE INDEX IF NOT EXISTS documents_lifecycle_category_idx
  ON documents (lifecycle_status, category, uploaded_at DESC);

CREATE INDEX IF NOT EXISTS documents_content_hash_idx
  ON documents (content_hash);

CREATE TABLE IF NOT EXISTS document_lifecycle_events (
  id BIGSERIAL PRIMARY KEY,
  document_id UUID NOT NULL REFERENCES documents(id),
  actor_wallet CHAR(42),
  action VARCHAR(32) NOT NULL
    CHECK (action IN (
      'upload_reserved', 'upload_verified', 'upload_failed', 'archived',
      'object_missing', 'object_restored', 'integrity_failed',
      'cleanup_queued', 'cleanup_completed'
    )),
  previous_status VARCHAR(24),
  new_status VARCHAR(24),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_lifecycle_events_document_idx
  ON document_lifecycle_events (document_id, occurred_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS document_object_cleanup_queue (
  id BIGSERIAL PRIMARY KEY,
  object_key VARCHAR(255) NOT NULL UNIQUE,
  reason VARCHAR(64) NOT NULL,
  object_last_modified TIMESTAMPTZ NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'retry', 'completed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error VARCHAR(1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS document_object_cleanup_ready_idx
  ON document_object_cleanup_queue (next_attempt_at, id)
  WHERE status IN ('pending', 'retry');

CREATE TABLE IF NOT EXISTS document_storage_reconcile_state (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_document_id UUID,
  last_object_key VARCHAR(255),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO document_storage_reconcile_state (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS document_access_assignments (
  lawyer_wallet CHAR(42) NOT NULL,
  application_id VARCHAR(255),
  property_id VARCHAR(255),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  granted_by CHAR(42) NOT NULL,
  revoked_at TIMESTAMPTZ,
  CHECK (
    (application_id IS NOT NULL AND property_id IS NULL)
    OR (application_id IS NULL AND property_id IS NOT NULL)
  )
);

ALTER TABLE document_access_assignments
  ADD COLUMN IF NOT EXISTS id BIGSERIAL;

ALTER TABLE document_access_assignments
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

ALTER TABLE document_access_assignments
  ADD COLUMN IF NOT EXISTS updated_by CHAR(42);

CREATE UNIQUE INDEX IF NOT EXISTS document_access_assignments_id_uq
  ON document_access_assignments (id);

CREATE TABLE IF NOT EXISTS lawyer_assignment_events (
  id BIGSERIAL PRIMARY KEY,
  assignment_id BIGINT NOT NULL REFERENCES document_access_assignments(id),
  actor_wallet CHAR(42) NOT NULL,
  action VARCHAR(16) NOT NULL CHECK (action IN ('created', 'updated', 'revoked')),
  previous_lawyer_wallet CHAR(42),
  new_lawyer_wallet CHAR(42),
  previous_application_id VARCHAR(255),
  new_application_id VARCHAR(255),
  previous_property_id VARCHAR(255),
  new_property_id VARCHAR(255),
  reason VARCHAR(1000),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lawyer_assignment_events_assignment_idx
  ON lawyer_assignment_events (assignment_id, occurred_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS lawyer_reviews (
  id UUID PRIMARY KEY,
  assignment_id BIGINT NOT NULL REFERENCES document_access_assignments(id),
  lawyer_wallet CHAR(42) NOT NULL,
  application_id VARCHAR(255),
  property_id VARCHAR(255),
  document_id UUID REFERENCES documents(id),
  recommendation VARCHAR(32) NOT NULL
    CHECK (recommendation IN ('approve', 'reject', 'request_changes', 'information_only')),
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 10000),
  status VARCHAR(24) NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted', 'accepted', 'changes_requested', 'rejected', 'closed')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (application_id IS NOT NULL AND property_id IS NULL)
    OR (application_id IS NULL AND property_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS lawyer_reviews_assignment_document_uq
  ON lawyer_reviews (assignment_id, document_id)
  WHERE document_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS lawyer_reviews_assignment_general_uq
  ON lawyer_reviews (assignment_id)
  WHERE document_id IS NULL;

CREATE INDEX IF NOT EXISTS lawyer_reviews_lawyer_status_idx
  ON lawyer_reviews (lower(lawyer_wallet), status, submitted_at DESC);

CREATE INDEX IF NOT EXISTS lawyer_reviews_property_idx
  ON lawyer_reviews (property_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS lawyer_reviews_application_idx
  ON lawyer_reviews (application_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS lawyer_review_decisions (
  id BIGSERIAL PRIMARY KEY,
  review_id UUID NOT NULL REFERENCES lawyer_reviews(id),
  actor_wallet CHAR(42) NOT NULL,
  previous_status VARCHAR(24) NOT NULL,
  new_status VARCHAR(24) NOT NULL
    CHECK (new_status IN ('accepted', 'changes_requested', 'rejected', 'closed')),
  note VARCHAR(2000) NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lawyer_review_decisions_review_idx
  ON lawyer_review_decisions (review_id, occurred_at ASC, id ASC);

CREATE UNIQUE INDEX IF NOT EXISTS document_access_assignments_application_uq
  ON document_access_assignments (lower(lawyer_wallet), application_id)
  WHERE application_id IS NOT NULL AND revoked_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS document_access_assignments_property_uq
  ON document_access_assignments (lower(lawyer_wallet), property_id)
  WHERE property_id IS NOT NULL AND revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS document_access_assignments_lawyer_idx
  ON document_access_assignments (lower(lawyer_wallet));

CREATE TABLE IF NOT EXISTS document_access_events (
  id BIGSERIAL PRIMARY KEY,
  document_id UUID,
  wallet_address CHAR(42) NOT NULL,
  action VARCHAR(32) NOT NULL,
  allowed BOOLEAN NOT NULL,
  reason VARCHAR(64) NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ownership_sync_state (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_processed_block BIGINT NOT NULL DEFAULT 0,
  reconciled_at TIMESTAMPTZ,
  canonical_block_hash CHAR(66)
);

CREATE TABLE IF NOT EXISTS property_ownership (
  property_id VARCHAR(255) PRIMARY KEY,
  owner_wallet CHAR(42) NOT NULL,
  block_number BIGINT NOT NULL,
  transaction_hash CHAR(66) NOT NULL,
  log_index INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (transaction_hash, log_index)
);

CREATE TABLE IF NOT EXISTS ownership_reconciled_state (
  property_id VARCHAR(255) PRIMARY KEY,
  owner_wallet CHAR(42) NOT NULL,
  block_number BIGINT NOT NULL,
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ownership_block_hashes (
  block_number BIGINT PRIMARY KEY,
  block_hash CHAR(66) NOT NULL,
  finality_confirmed BOOLEAN NOT NULL DEFAULT false,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ownership_event_dedup (
  transaction_hash CHAR(66) NOT NULL,
  log_index INTEGER NOT NULL,
  block_number BIGINT NOT NULL,
  property_id VARCHAR(255) NOT NULL,
  owner_wallet CHAR(42) NOT NULL,
  block_hash CHAR(66) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (transaction_hash, log_index)
);

CREATE TABLE IF NOT EXISTS property_projection (
  property_id VARCHAR(255) PRIMARY KEY,
  current_owner CHAR(42),
  status VARCHAR(32) NOT NULL DEFAULT 'unregistered',
  registered_at TIMESTAMPTZ,
  last_transaction_hash CHAR(66),
  last_block_number BIGINT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS property_revisions (
  property_id VARCHAR(255) NOT NULL,
  revision_index BIGINT NOT NULL,
  doc_hash CHAR(66) NOT NULL,
  recorded_owner CHAR(42) NOT NULL,
  submitter CHAR(42) NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  file_url TEXT NOT NULL DEFAULT '',
  transaction_hash CHAR(66) NOT NULL,
  block_number BIGINT NOT NULL,
  log_index INTEGER NOT NULL,
  occurred_at TIMESTAMPTZ,
  UNIQUE (transaction_hash, log_index),
  UNIQUE (property_id, revision_index)
);

CREATE INDEX IF NOT EXISTS property_revisions_property_idx
  ON property_revisions(property_id, revision_index);

CREATE TABLE IF NOT EXISTS property_transactions (
  transaction_hash CHAR(66) PRIMARY KEY,
  property_id VARCHAR(255) NOT NULL,
  operation VARCHAR(32) NOT NULL,
  status VARCHAR(32) NOT NULL,
  from_wallet CHAR(42) NOT NULL,
  submitted_wallet CHAR(42),
  block_number BIGINT,
  error_message TEXT,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE property_transactions
  ALTER COLUMN block_number DROP NOT NULL;

ALTER TABLE property_transactions
  ADD COLUMN IF NOT EXISTS submitted_wallet CHAR(42);

ALTER TABLE property_transactions
  ADD COLUMN IF NOT EXISTS error_message TEXT;

ALTER TABLE property_transactions
  ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS property_transactions_property_idx
  ON property_transactions(property_id, reconciled_at DESC);

CREATE INDEX IF NOT EXISTS property_transactions_status_idx
  ON property_transactions(status, submitted_at);

CREATE TABLE IF NOT EXISTS property_ownership_history (
  property_id VARCHAR(255) NOT NULL,
  previous_owner CHAR(42) NOT NULL,
  new_owner CHAR(42) NOT NULL,
  transaction_hash CHAR(66) NOT NULL,
  block_number BIGINT NOT NULL,
  log_index INTEGER NOT NULL,
  occurred_at TIMESTAMPTZ,
  UNIQUE (transaction_hash, log_index)
);

CREATE TABLE IF NOT EXISTS property_sync_state (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_processed_block BIGINT NOT NULL DEFAULT 0,
  reconciled_at TIMESTAMPTZ,
  canonical_block_hash CHAR(66),
  reorganization_count BIGINT NOT NULL DEFAULT 0
);

ALTER TABLE property_sync_state
  ADD COLUMN IF NOT EXISTS reorganization_count BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS property_sync_blocks (
  block_number BIGINT PRIMARY KEY CHECK (block_number > 0),
  block_hash CHAR(66) NOT NULL,
  parent_hash CHAR(66) NOT NULL,
  confirmation_depth INTEGER NOT NULL CHECK (confirmation_depth > 0),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS property_event_dedup (
  transaction_hash CHAR(66) NOT NULL,
  log_index INTEGER NOT NULL,
  block_number BIGINT NOT NULL,
  event_name VARCHAR(32) NOT NULL,
  property_id VARCHAR(255) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (transaction_hash, log_index)
);

ALTER TABLE property_event_dedup
  ADD COLUMN IF NOT EXISTS block_hash CHAR(66);
