-- Speeds duplicate-file checks. Existing rows stay valid; only new uploads store sha256.
CREATE INDEX IF NOT EXISTS idx_files_documents_org_sha256
  ON files_documents (organization_id, ((metadata->>'sha256')))
  WHERE metadata->>'sha256' IS NOT NULL;
