import { neon } from '@neondatabase/serverless'
import { normalisePermissions, type ApiPermissions } from '../shared/api-tokens'

const enc = new TextEncoder()
function b64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}
function unb64url(value: string): Uint8Array {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4)
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0))
}
export function generateToken(): string {
  return `inv_live_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`
}
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(token))
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}
async function key(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest('SHA-256', enc.encode(`${secret}:invoiceui-api-token-v1`))
  return crypto.subtle.importKey('raw', material, 'AES-GCM', false, ['encrypt', 'decrypt'])
}
export async function encryptToken(secret: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(secret), enc.encode(token))
  return `${b64url(iv)}.${b64url(new Uint8Array(ct))}`
}
export async function decryptToken(secret: string, ciphertext: string): Promise<string> {
  const [iv, ct] = ciphertext.split('.')
  if (!iv || !ct) throw new Error('bad ciphertext')
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64url(iv) as BufferSource }, await key(secret), unb64url(ct) as BufferSource)
  return new TextDecoder().decode(plain)
}

export interface ApiTokenRow {
  id: string; owner_id: string; name: string; token_prefix: string
  permissions: ApiPermissions; expires_at: string | null; last_used_at: string | null
  revoked_at: string | null; created_at: string; updated_at: string
}

let ensured: Promise<void> | null = null
/** Create the token table on first use so deploys never wait on a manual migration. */
export function ensureTokenTable(env: Env): Promise<void> {
  if (!ensured) {
    ensured = (async () => {
      const sql = neon(env.DATABASE_URL)
      await sql.transaction([
        sql`CREATE TABLE IF NOT EXISTS invoice_api_tokens (id text PRIMARY KEY, owner_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE, name text NOT NULL, token_hash text NOT NULL UNIQUE, token_ciphertext text NOT NULL, token_prefix text NOT NULL, permissions jsonb NOT NULL DEFAULT '{}'::jsonb, expires_at timestamptz, last_used_at timestamptz, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())`,
        sql`ALTER TABLE invoice_api_tokens ENABLE ROW LEVEL SECURITY`,
        sql`ALTER TABLE invoice_api_tokens FORCE ROW LEVEL SECURITY`,
        sql`DROP POLICY IF EXISTS invoice_api_tokens_isolation ON invoice_api_tokens`,
        sql`CREATE POLICY invoice_api_tokens_isolation ON invoice_api_tokens FOR ALL USING (owner_id = NULLIF(current_setting('app.current_user_id', true), '') OR token_hash = NULLIF(current_setting('app.api_token_hash', true), '')) WITH CHECK (owner_id = NULLIF(current_setting('app.current_user_id', true), '') OR token_hash = NULLIF(current_setting('app.api_token_hash', true), ''))`,
        sql`GRANT ALL ON TABLE invoice_api_tokens TO invoiceui_app`,
      ])
    })().catch(error => { ensured = null; throw error })
  }
  return ensured
}

async function ownerQuery<T>(env: Env, owner: string, query: unknown): Promise<T[]> {
  const sql = neon(env.DATABASE_URL)
  const [, , rows] = await sql.transaction([
    sql`SET LOCAL ROLE invoiceui_app`,
    sql`SELECT set_config('app.current_user_id', ${owner}, true)`,
    query,
  ] as never) as [unknown, unknown, T[]]
  return rows
}

export async function listTokens(env: Env, owner: string): Promise<ApiTokenRow[]> {
  await ensureTokenTable(env)
  const sql = neon(env.DATABASE_URL)
  return ownerQuery(env, owner, sql`SELECT id, owner_id, name, token_prefix, permissions, expires_at, last_used_at, revoked_at, created_at, updated_at FROM invoice_api_tokens WHERE owner_id = ${owner} ORDER BY created_at DESC`)
}

export async function createToken(env: Env, owner: string, input: { name: string; permissions: unknown; expiresAt?: string | null }): Promise<{ row: ApiTokenRow; token: string }> {
  await ensureTokenTable(env)
  const token = generateToken()
  const sql = neon(env.DATABASE_URL)
  const rows = await ownerQuery<ApiTokenRow>(env, owner, sql`INSERT INTO invoice_api_tokens (id, owner_id, name, token_hash, token_ciphertext, token_prefix, permissions, expires_at) VALUES (${crypto.randomUUID()}, ${owner}, ${input.name}, ${await hashToken(token)}, ${await encryptToken(env.BETTER_AUTH_SECRET, token)}, ${token.slice(0, 16)}, ${JSON.stringify(normalisePermissions(input.permissions))}::jsonb, ${input.expiresAt ?? null}) RETURNING id, owner_id, name, token_prefix, permissions, expires_at, last_used_at, revoked_at, created_at, updated_at`)
  return { row: rows[0]!, token }
}

export async function updateToken(env: Env, owner: string, id: string, input: { name?: string; permissions?: unknown; expiresAt?: string | null }): Promise<ApiTokenRow | null> {
  await ensureTokenTable(env)
  const sql = neon(env.DATABASE_URL)
  const current = (await listTokens(env, owner)).find(t => t.id === id && !t.revoked_at)
  if (!current) return null
  const rows = await ownerQuery<ApiTokenRow>(env, owner, sql`UPDATE invoice_api_tokens SET name = ${input.name ?? current.name}, permissions = ${JSON.stringify(input.permissions === undefined ? normalisePermissions(current.permissions) : normalisePermissions(input.permissions))}::jsonb, expires_at = ${input.expiresAt === undefined ? current.expires_at : input.expiresAt}, updated_at = now() WHERE id = ${id} AND owner_id = ${owner} AND revoked_at IS NULL RETURNING id, owner_id, name, token_prefix, permissions, expires_at, last_used_at, revoked_at, created_at, updated_at`)
  return rows[0] ?? null
}

export async function revealToken(env: Env, owner: string, id: string): Promise<string | null> {
  await ensureTokenTable(env)
  const sql = neon(env.DATABASE_URL)
  const rows = await ownerQuery<{ token_ciphertext: string }>(env, owner, sql`SELECT token_ciphertext FROM invoice_api_tokens WHERE id = ${id} AND owner_id = ${owner} AND revoked_at IS NULL`)
  if (!rows[0]) return null
  return decryptToken(env.BETTER_AUTH_SECRET, rows[0].token_ciphertext)
}

export async function rotateToken(env: Env, owner: string, id: string): Promise<string | null> {
  await ensureTokenTable(env)
  const token = generateToken()
  const sql = neon(env.DATABASE_URL)
  const rows = await ownerQuery<{ id: string }>(env, owner, sql`UPDATE invoice_api_tokens SET token_hash = ${await hashToken(token)}, token_ciphertext = ${await encryptToken(env.BETTER_AUTH_SECRET, token)}, token_prefix = ${token.slice(0, 16)}, updated_at = now() WHERE id = ${id} AND owner_id = ${owner} AND revoked_at IS NULL RETURNING id`)
  return rows[0] ? token : null
}

export async function revokeToken(env: Env, owner: string, id: string): Promise<boolean> {
  await ensureTokenTable(env)
  const sql = neon(env.DATABASE_URL)
  const rows = await ownerQuery<{ id: string }>(env, owner, sql`UPDATE invoice_api_tokens SET revoked_at = now(), updated_at = now() WHERE id = ${id} AND owner_id = ${owner} AND revoked_at IS NULL RETURNING id`)
  return rows.length > 0
}

export interface TokenAuth { owner: string; tokenId: string; name: string; permissions: ApiPermissions }
export async function authenticateToken(env: Env, presented: string): Promise<TokenAuth | null> {
  if (!presented.startsWith('inv_live_')) return null
  await ensureTokenTable(env)
  const hash = await hashToken(presented)
  const sql = neon(env.DATABASE_URL)
  const [, , rows] = await sql.transaction([
    sql`SET LOCAL ROLE invoiceui_app`,
    sql`SELECT set_config('app.api_token_hash', ${hash}, true)`,
    sql`UPDATE invoice_api_tokens SET last_used_at = now() WHERE token_hash = ${hash} AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) RETURNING id, owner_id, name, permissions`,
  ]) as [unknown, unknown, Array<{ id: string; owner_id: string; name: string; permissions: ApiPermissions }>]
  const row = rows[0]
  if (!row) return null
  return { owner: row.owner_id, tokenId: row.id, name: row.name, permissions: normalisePermissions(row.permissions) }
}
