CREATE INDEX IF NOT EXISTS idx_memberships_user_org_active
  ON memberships (user_id, organization_id, is_active);

CREATE INDEX IF NOT EXISTS idx_bank_transactions_org_account_date
  ON bank_transactions (organization_id, bank_account_id, txn_date DESC);

CREATE INDEX IF NOT EXISTS idx_accounts_org_type
  ON accounts (organization_id, type);

CREATE INDEX IF NOT EXISTS idx_journal_entries_org_status_entry_date
  ON journal_entries (organization_id, status, entry_date DESC);
