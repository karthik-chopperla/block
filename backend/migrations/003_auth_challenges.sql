CREATE TABLE IF NOT EXISTS auth_challenges (
  wallet_address VARCHAR(42) PRIMARY KEY,
  nonce VARCHAR(64) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (nonce ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS auth_challenges_expiry_idx
  ON auth_challenges (expires_at);
