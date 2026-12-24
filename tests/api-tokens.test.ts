import { describe, expect, it } from 'vitest'
import { API_ENDPOINTS, COMMAND_PERMISSIONS, endpointsForPermissions, hasPermission, normalisePermissions, presetPermissions } from '../src/shared/api-tokens'
import { commandSchema } from '../src/shared/domain'
import { decryptToken, encryptToken, generateToken, hashToken } from '../src/worker/tokens'

describe('api token permissions', () => {
  it('presets exclude tokens unless full', () => {
    expect(hasPermission(presetPermissions('read'), 'invoices', 'read')).toBe(true)
    expect(hasPermission(presetPermissions('read'), 'invoices', 'write')).toBe(false)
    expect(hasPermission(presetPermissions('write'), 'delivery', 'admin')).toBe(false)
    expect(hasPermission(presetPermissions('write'), 'tokens', 'read')).toBe(false)
    expect(hasPermission(presetPermissions('full'), 'tokens', 'admin')).toBe(true)
  })
  it('admin implies write and read', () => {
    const p = normalisePermissions({ invoices: { admin: true } })
    expect(p.invoices).toEqual({ read: true, write: true, admin: true })
    expect(p.clients.read).toBe(false)
  })
  it('every command type has a permission', () => {
    const types = commandSchema.options.map(o => o.shape.type.value as string)
    expect(types.length).toBeGreaterThan(50)
    for (const t of types) expect(COMMAND_PERMISSIONS[t], t).toBeDefined()
    expect(Object.keys(COMMAND_PERMISSIONS).sort()).toEqual([...types].sort())
  })
  it('catalogue covers data, commands and token management', () => {
    expect(API_ENDPOINTS.length).toBeGreaterThan(90)
    expect(endpointsForPermissions(presetPermissions('read')).every(e => e.action === 'read')).toBe(true)
    expect(endpointsForPermissions(presetPermissions('full')).length).toBe(API_ENDPOINTS.length)
  })
  it('token crypto round-trips and hashes differ', async () => {
    const token = generateToken()
    expect(token.startsWith('inv_live_')).toBe(true)
    const ct = await encryptToken('test-secret', token)
    expect(ct).not.toContain(token)
    expect(await decryptToken('test-secret', ct)).toBe(token)
    expect(await hashToken(token)).toHaveLength(64)
    expect(await hashToken(token)).not.toBe(await hashToken(generateToken()))
  })
})
