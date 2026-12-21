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

CREATE UNIQUE INDEX IF NOT EXISTS lawyer_applications_active_wallet_uq
  ON lawyer_applications (lower(wallet_address))
  WHERE status IN ('pending', 'approved');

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
