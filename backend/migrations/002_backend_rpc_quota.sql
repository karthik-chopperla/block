CREATE TABLE IF NOT EXISTS backend_rpc_quota_usage (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  month_start DATE NOT NULL,
  monthly_reserved_cu BIGINT NOT NULL DEFAULT 0 CHECK (monthly_reserved_cu >= 0),
  monthly_budget_cu BIGINT NOT NULL CHECK (monthly_budget_cu > 0),
  cu_per_second_budget INTEGER NOT NULL CHECK (cu_per_second_budget > 0),
  throughput_tokens NUMERIC NOT NULL CHECK (throughput_tokens >= 0),
  throughput_updated_at TIMESTAMPTZ NOT NULL
);
