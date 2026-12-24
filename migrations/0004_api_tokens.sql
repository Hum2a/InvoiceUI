-- Agent API tokens: hashed for lookup, AES-GCM ciphertext so the owner can copy again.
CREATE TABLE IF NOT EXISTS invoice_api_tokens (id text PRIMARY KEY, owner_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE, name text NOT NULL, token_hash text NOT NULL UNIQUE, token_ciphertext text NOT NULL, token_prefix text NOT NULL, permissions jsonb NOT NULL DEFAULT '{}'::jsonb, expires_at timestamptz, last_used_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE invoice_api_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice_api_tokens FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoice_api_tokens_isolation ON invoice_api_tokens;
CREATE POLICY invoice_api_tokens_isolation ON invoice_api_tokens FOR ALL USING (owner_id = NULLIF(current_setting('app.current_user_id', true), '') OR token_hash = NULLIF(current_setting('app.api_token_hash', true), '')) WITH CHECK (owner_id = NULLIF(current_setting('app.current_user_id', true), '') OR token_hash = NULLIF(current_setting('app.api_token_hash', true), ''));
GRANT ALL ON TABLE invoice_api_tokens TO invoiceui_app;
