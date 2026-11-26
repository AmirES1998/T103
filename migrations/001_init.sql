-- 001_init.sql: Core double-entry ledger, deposits, withdrawals, daily usage, idempotency

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('IRT', 'USDT')),
  purpose TEXT NOT NULL CHECK (
    purpose IN (
      'AVAILABLE',
      'RESERVED',
      'PSP_CLEARING',
      'PAYOUT_CLEARING',
      'ADJUSTMENT_OFFSET',
      'FEE_REVENUE'
    )
  ),
  balance NUMERIC(38, 0) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner, currency, purpose),
  CONSTRAINT chk_user_available_non_negative CHECK (
    owner = 'SYSTEM' OR purpose <> 'AVAILABLE' OR balance >= 0
  ),
  CONSTRAINT chk_user_reserved_non_negative CHECK (
    owner = 'SYSTEM' OR purpose <> 'RESERVED' OR balance >= 0
  )
);

CREATE TABLE journals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  currency TEXT NOT NULL CHECK (currency IN ('IRT', 'USDT')),
  operation_type TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  posting_kind TEXT NOT NULL,
  description TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (operation_type, operation_id, posting_kind)
);

CREATE TABLE entries (
  id BIGSERIAL PRIMARY KEY,
  journal_id UUID NOT NULL REFERENCES journals(id),
  account_id UUID NOT NULL REFERENCES accounts(id),
  amount NUMERIC(38, 0) NOT NULL CHECK (amount <> 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_entries_account_cursor ON entries (account_id, created_at DESC, id DESC);
CREATE INDEX idx_entries_journal ON entries (journal_id);

-- Enforce append-only immutability on journals and entries
CREATE OR REPLACE FUNCTION prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Ledger tables (%) are immutable; use a compensating journal instead', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_journals_immutable
  BEFORE UPDATE OR DELETE ON journals
  FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

CREATE TRIGGER trg_entries_immutable
  BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

CREATE TABLE daily_usage (
  user_id TEXT NOT NULL,
  business_date DATE NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('IRT', 'USDT')),
  total_amount NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  PRIMARY KEY (user_id, business_date, currency)
);

CREATE TABLE deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  amount NUMERIC(38, 0) NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (
    status IN ('CREATED', 'AWAITING_PAYMENT', 'VERIFYING', 'SUCCEEDED', 'FAILED', 'NEEDS_REVIEW')
  ),
  psp_token TEXT UNIQUE,
  payment_url TEXT,
  psp_ref_id TEXT,
  failure_reason TEXT,
  next_poll_at TIMESTAMPTZ,
  locked_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_deposits_poll
  ON deposits (next_poll_at)
  WHERE status IN ('AWAITING_PAYMENT', 'VERIFYING');

CREATE INDEX idx_deposits_user ON deposits (user_id, created_at DESC);

CREATE TABLE withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (currency IN ('IRT', 'USDT')),
  amount NUMERIC(38, 0) NOT NULL CHECK (amount > 0),
  fee NUMERIC(38, 0) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  destination TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  business_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('RESERVED', 'SUBMITTING', 'PENDING', 'SUCCEEDED', 'FAILED', 'NEEDS_REVIEW')
  ),
  provider_ref TEXT,
  failure_reason TEXT,
  next_poll_at TIMESTAMPTZ,
  locked_until TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_withdrawals_poll
  ON withdrawals (next_poll_at)
  WHERE status IN ('RESERVED', 'SUBMITTING', 'PENDING');

CREATE INDEX idx_withdrawals_user ON withdrawals (user_id, created_at DESC);

CREATE TABLE idempotency_keys (
  endpoint TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED')),
  response_status INTEGER,
  response_body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (endpoint, key)
);
