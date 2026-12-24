import { useEffect, useState } from 'react'
import { API_RESOURCES, emptyPermissions, presetPermissions, type ApiAction, type ApiPermissions, type ApiResource } from '../../shared/api-tokens'
import { api } from '../workspace'
import { Button, useConfirm } from './ui'
import { Copy, Trash2 } from './ui/AnimatedIcon'

interface TokenRow {
  id: string; name: string; prefix: string; permissions: ApiPermissions
  expiresAt: string | null; lastUsedAt: string | null; revokedAt: string | null
  createdAt: string; endpointCount: number
}

const ACTIONS: ApiAction[] = ['read', 'write', 'admin']

export function TokenSettings() {
  const { confirm } = useConfirm()
  const [tokens, setTokens] = useState<TokenRow[]>([])
  const [name, setName] = useState('Turtwig')
  const [preset, setPreset] = useState<'read' | 'write' | 'full' | 'custom'>('write')
  const [custom, setCustom] = useState<ApiPermissions>(() => presetPermissions('write'))
  const [expiry, setExpiry] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState('')

  const load = async () => {
    try {
      const result = await api<{ tokens: TokenRow[] }>('/api/private/tokens')
      setTokens(result.tokens)
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Could not load tokens')
    }
  }
  useEffect(() => { void load() }, [])

  const copy = async (value: string, label: string) => {
    await navigator.clipboard.writeText(value)
    setMessage(`${label} copied. Paste it into the agent's secure vault, never chat.`)
  }

  const create = async () => {
    setBusy(true); setMessage('')
    try {
      const result = await api<{ value: string }>('/api/private/tokens', {
        method: 'POST',
        body: JSON.stringify({ name: name.trim() || 'Agent', permissions: preset === 'custom' ? custom : presetPermissions(preset), expiresAt: expiry ? new Date(expiry).toISOString() : null }),
      })
      await copy(result.value, 'New token')
      await load()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Could not create token')
    } finally { setBusy(false) }
  }

  const savePermissions = async (token: TokenRow, permissions: ApiPermissions) => {
    setTokens(list => list.map(t => t.id === token.id ? { ...t, permissions } : t))
    try {
      await api(`/api/private/tokens/${token.id}`, { method: 'PATCH', body: JSON.stringify({ permissions }) })
      setMessage(`Permissions saved for ${token.name}.`)
      await load()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Could not save permissions')
      await load()
    }
  }

  const toggle = (perms: ApiPermissions, resource: ApiResource, action: ApiAction): ApiPermissions => {
    const next = { ...emptyPermissions(), ...perms }
    const current = { ...next[resource] }
    current[action] = !current[action]
    if (current.admin) { current.write = true; current.read = true }
    if (current.write) current.read = true
    if (!current.read) { current.write = false; current.admin = false }
    if (!current.write) current.admin = false
    next[resource] = current
    return next
  }

  const grid = (perms: ApiPermissions, onChange: (p: ApiPermissions) => void) => (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead><tr className="text-left opacity-60"><th className="py-1 pr-2">Area</th>{ACTIONS.map(a => <th key={a} className="py-1 px-2 capitalize">{a}</th>)}</tr></thead>
        <tbody>
          {API_RESOURCES.map(r => (
            <tr key={r.id} className="border-t border-[var(--line)]">
              <td className="py-2 pr-2"><strong>{r.label}</strong><div className="text-xs opacity-60">{r.description}</div></td>
              {ACTIONS.map(a => (
                <td key={a} className="py-2 px-2">
                  <input type="checkbox" aria-label={`${r.label} ${a}`} checked={Boolean(perms[r.id]?.[a])} onChange={() => onChange(toggle(perms, r.id, a))} className="h-5 w-5 accent-emerald-500" />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  return (
    <section className="panel space-y-4 mt-6">
      <div>
        <p className="eyebrow">Agents</p>
        <h2>API tokens &amp; MCP</h2>
        <p className="muted">Give an agent a token and it can use the MCP endpoint at <code>/api/mcp</code> or the API directly. Every data area has its own read, write and admin permission. Tokens can be copied again any time.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="field"><span>Token name</span><input value={name} onChange={e => setName(e.target.value)} placeholder="Turtwig" /></label>
        <label className="field"><span>Access</span>
          <select value={preset} onChange={e => setPreset(e.target.value as typeof preset)}>
            <option value="read">Read only</option>
            <option value="write">Read + write (recommended)</option>
            <option value="full">Full, including admin</option>
            <option value="custom">Custom per area</option>
          </select>
        </label>
        <label className="field"><span>Expires (optional)</span><input type="date" value={expiry} onChange={e => setExpiry(e.target.value)} /></label>
      </div>
      {preset === 'custom' && grid(custom, setCustom)}
      <Button variant="primary" disabled={busy} onClick={() => void create()}>{busy ? 'Creating...' : 'Create token and copy it'}</Button>
      {message && <p className="notice" role="status">{message}</p>}
      <div className="space-y-3">
        {tokens.filter(t => !t.revokedAt).map(token => (
          <div key={token.id} className="rounded-xl border border-[var(--line)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{token.name}</strong>
              <code className="text-xs opacity-60">{token.prefix}...</code>
              <span className="text-xs opacity-60">{token.endpointCount} endpoints{token.lastUsedAt ? ` - last used ${new Date(token.lastUsedAt).toLocaleString('en-GB')}` : ' - never used'}{token.expiresAt ? ` - expires ${new Date(token.expiresAt).toLocaleDateString('en-GB')}` : ''}</span>
              <span className="flex-1" />
              <Button onClick={() => void api<{ value: string }>(`/api/private/tokens/${token.id}/reveal`, { method: 'POST', body: '{}' }).then(r => copy(r.value, token.name)).catch(e => setMessage(e.message))}><Copy size={13} animateOnHover /> Copy</Button>
              <Button onClick={() => setExpanded(expanded === token.id ? '' : token.id)}>{expanded === token.id ? 'Hide permissions' : 'Permissions'}</Button>
              <Button onClick={async () => { if (await confirm({ title: `Rotate ${token.name}?`, description: 'The old token stops working immediately. The new one is copied to your clipboard.', confirmText: 'Rotate token' })) { const r = await api<{ value: string }>(`/api/private/tokens/${token.id}/rotate`, { method: 'POST', body: '{}' }); await copy(r.value, 'New token'); await load() } }}>Rotate</Button>
              <Button onClick={async () => { if (await confirm({ title: `Revoke ${token.name}?`, description: 'This token stops working immediately and cannot be restored.', confirmText: 'Revoke token', confirmVariant: 'danger' })) { await api(`/api/private/tokens/${token.id}`, { method: 'DELETE' }); await load() } }}><Trash2 size={13} animateOnHover /> Revoke</Button>
            </div>
            {expanded === token.id && <div className="mt-3">{grid(token.permissions, p => void savePermissions(token, p))}<p className="text-xs opacity-60 mt-2">Changes save as you tap. Admin includes write and read.</p></div>}
          </div>
        ))}
        {!tokens.some(t => !t.revokedAt) && <p className="muted">No tokens yet. Create one above.</p>}
      </div>
    </section>
  )
}
