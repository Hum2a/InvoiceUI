import { z } from 'zod'

/** Every InvoiceUI data area a token can be granted, independently. */
export const API_RESOURCES = [
  { id: 'overview', label: 'Overview & attention', description: 'Metrics, attention queue, whoami and the agent guide' },
  { id: 'business', label: 'Business & profiles', description: 'Business details, logo, trading profiles and onboarding' },
  { id: 'clients', label: 'Clients', description: 'Client records' },
  { id: 'projects', label: 'Projects & milestones', description: 'Projects and their milestones' },
  { id: 'services', label: 'Services & starters', description: 'Service catalogue and invoice starters' },
  { id: 'invoices', label: 'Invoices', description: 'Drafts, issued invoices, credit notes, attachments and PDFs. Voiding and deleting need Admin' },
  { id: 'payments', label: 'Payments', description: 'Invoice payments, client payments, allocations, refunds and receipts' },
  { id: 'quotes', label: 'Quotes', description: 'Quotes from creation to conversion' },
  { id: 'work', label: 'Work entries', description: 'Billable work entries' },
  { id: 'delivery', label: 'Email, sharing & schedules', description: 'Messages, sending, reminders, recurring schedules, share links and client portals. Sending and sharing need Admin' },
  { id: 'data', label: 'Workspace, audit & export', description: 'Full workspace, sequence, audit log and exports. Export needs Admin' },
  { id: 'tokens', label: 'API tokens', description: 'List, create, edit, reveal, rotate and revoke tokens. Leave off unless an agent must manage tokens' },
] as const
export type ApiResource = (typeof API_RESOURCES)[number]['id']
export const apiResourceSchema = z.enum(API_RESOURCES.map(r => r.id) as [ApiResource, ...ApiResource[]])
export type ApiAction = 'read' | 'write' | 'admin'
export const resourcePermissionSchema = z.object({ read: z.boolean().default(false), write: z.boolean().default(false), admin: z.boolean().default(false) })
export type ResourcePermission = z.infer<typeof resourcePermissionSchema>
export const apiPermissionsSchema = z.partialRecord(apiResourceSchema, resourcePermissionSchema).default({})
export type ApiPermissions = Partial<Record<ApiResource, ResourcePermission>>

export function emptyPermissions(): Record<ApiResource, ResourcePermission> {
  return Object.fromEntries(API_RESOURCES.map(r => [r.id, { read: false, write: false, admin: false }])) as Record<ApiResource, ResourcePermission>
}
export function normalisePermissions(input: unknown): Record<ApiResource, ResourcePermission> {
  const parsed = apiPermissionsSchema.safeParse(input ?? {})
  const base = emptyPermissions()
  if (!parsed.success) return base
  for (const r of API_RESOURCES) {
    const p = parsed.data[r.id]
    if (p) base[r.id] = { read: p.read || p.write || p.admin, write: p.write || p.admin, admin: p.admin }
  }
  return base
}
export function presetPermissions(preset: 'read' | 'write' | 'full'): Record<ApiResource, ResourcePermission> {
  const base = emptyPermissions()
  for (const r of API_RESOURCES) {
    if (r.id === 'tokens' && preset !== 'full') continue
    base[r.id] = { read: true, write: preset !== 'read', admin: preset === 'full' }
  }
  return base
}
export function hasPermission(perms: ApiPermissions, resource: ApiResource, action: ApiAction): boolean {
  const p = normalisePermissions(perms)[resource]
  return action === 'read' ? p.read : action === 'write' ? p.write : p.admin
}

/** Every workspace command, mapped to the permission it needs. */
export const COMMAND_PERMISSIONS: Record<string, { resource: ApiResource; action: ApiAction }> = {
  business: { resource: 'business', action: 'write' },
  dismissOnboarding: { resource: 'business', action: 'write' },
  createBusinessProfile: { resource: 'business', action: 'write' },
  switchBusinessProfile: { resource: 'business', action: 'write' },
  updateBusinessProfile: { resource: 'business', action: 'write' },
  deleteBusinessProfile: { resource: 'business', action: 'admin' },
  client: { resource: 'clients', action: 'write' },
  deleteClient: { resource: 'clients', action: 'admin' },
  project: { resource: 'projects', action: 'write' },
  deleteProject: { resource: 'projects', action: 'admin' },
  createMilestone: { resource: 'projects', action: 'write' },
  updateMilestone: { resource: 'projects', action: 'write' },
  deleteMilestone: { resource: 'projects', action: 'admin' },
  billMilestone: { resource: 'projects', action: 'write' },
  releaseMilestone: { resource: 'projects', action: 'write' },
  service: { resource: 'services', action: 'write' },
  deleteService: { resource: 'services', action: 'admin' },
  starter: { resource: 'services', action: 'write' },
  deleteStarter: { resource: 'services', action: 'admin' },
  draft: { resource: 'invoices', action: 'write' },
  deleteDraft: { resource: 'invoices', action: 'admin' },
  updateIssuedInvoice: { resource: 'invoices', action: 'write' },
  issue: { resource: 'invoices', action: 'write' },
  duplicate: { resource: 'invoices', action: 'write' },
  archive: { resource: 'invoices', action: 'write' },
  void: { resource: 'invoices', action: 'admin' },
  creditNote: { resource: 'invoices', action: 'write' },
  updateInternalNotes: { resource: 'invoices', action: 'write' },
  attachment: { resource: 'invoices', action: 'write' },
  deleteAttachment: { resource: 'invoices', action: 'admin' },
  updateAttachmentVisibility: { resource: 'invoices', action: 'write' },
  payment: { resource: 'payments', action: 'write' },
  reverse: { resource: 'payments', action: 'admin' },
  clientPayment: { resource: 'payments', action: 'write' },
  allocatePayment: { resource: 'payments', action: 'write' },
  refundPayment: { resource: 'payments', action: 'admin' },
  reverseClientPayment: { resource: 'payments', action: 'admin' },
  recordClientPaymentNotice: { resource: 'payments', action: 'write' },
  dismissPaymentNotice: { resource: 'payments', action: 'write' },
  createQuote: { resource: 'quotes', action: 'write' },
  updateQuote: { resource: 'quotes', action: 'write' },
  sendQuote: { resource: 'quotes', action: 'admin' },
  reviseQuote: { resource: 'quotes', action: 'write' },
  acceptQuote: { resource: 'quotes', action: 'write' },
  declineQuote: { resource: 'quotes', action: 'write' },
  convertQuoteToInvoice: { resource: 'quotes', action: 'write' },
  deleteQuote: { resource: 'quotes', action: 'admin' },
  createWorkEntry: { resource: 'work', action: 'write' },
  updateWorkEntry: { resource: 'work', action: 'write' },
  deleteWorkEntry: { resource: 'work', action: 'admin' },
  billWorkEntries: { resource: 'work', action: 'write' },
  releaseWorkEntries: { resource: 'work', action: 'write' },
  share: { resource: 'delivery', action: 'admin' },
  revoke: { resource: 'delivery', action: 'admin' },
  schedule: { resource: 'delivery', action: 'write' },
  deleteSchedule: { resource: 'delivery', action: 'admin' },
  reminder: { resource: 'delivery', action: 'write' },
  pauseReminder: { resource: 'delivery', action: 'write' },
  message: { resource: 'delivery', action: 'write' },
  send: { resource: 'delivery', action: 'admin' },
  sharePortal: { resource: 'delivery', action: 'admin' },
  revokePortal: { resource: 'delivery', action: 'admin' },
}

/** Readable collections exposed one endpoint each. */
export const DATA_COLLECTIONS: Record<string, { resource: ApiResource; key: string }> = {
  business: { resource: 'business', key: 'business' },
  profiles: { resource: 'business', key: 'profiles' },
  clients: { resource: 'clients', key: 'clients' },
  projects: { resource: 'projects', key: 'projects' },
  services: { resource: 'services', key: 'services' },
  starters: { resource: 'services', key: 'starters' },
  invoices: { resource: 'invoices', key: 'invoices' },
  'credit-notes': { resource: 'invoices', key: 'creditNotes' },
  payments: { resource: 'payments', key: 'payments' },
  receipts: { resource: 'payments', key: 'receipts' },
  quotes: { resource: 'quotes', key: 'quotes' },
  'work-entries': { resource: 'work', key: 'workEntries' },
  schedules: { resource: 'delivery', key: 'schedules' },
  messages: { resource: 'delivery', key: 'messages' },
  sequence: { resource: 'data', key: 'sequence' },
  audit: { resource: 'data', key: 'audit' },
}

export type ApiEndpoint = { method: string; path: string; resource: ApiResource; action: ApiAction; description: string }
function buildEndpoints(): ApiEndpoint[] {
  const list: ApiEndpoint[] = [
    { method: 'GET', path: '/api/agent-guide', resource: 'overview', action: 'read', description: 'This guide: resources, permissions and every endpoint' },
    { method: 'POST', path: '/api/mcp', resource: 'overview', action: 'read', description: 'MCP endpoint (tools check their own permissions)' },
    { method: 'GET', path: '/api/private/whoami', resource: 'overview', action: 'read', description: 'Who this token or session is, and its permissions' },
    { method: 'GET', path: '/api/private/overview', resource: 'overview', action: 'read', description: 'Overview metrics (query: period, start, end)' },
    { method: 'GET', path: '/api/private/attention', resource: 'overview', action: 'read', description: 'Attention queue: overdue, unsent, failed delivery, payment notices' },
    { method: 'GET', path: '/api/private/workspace', resource: 'data', action: 'read', description: 'Full workspace document with version' },
    { method: 'GET', path: '/api/private/export', resource: 'data', action: 'admin', description: 'Backup export, JSON or ?format=zip with PDFs' },
    { method: 'GET', path: '/api/private/logo', resource: 'business', action: 'read', description: 'Business logo image' },
    { method: 'GET', path: '/api/private/invoices/:id/pdf', resource: 'invoices', action: 'read', description: 'Invoice PDF (?breakdown=true)' },
    { method: 'POST', path: '/api/private/dev/test-email', resource: 'delivery', action: 'admin', description: 'Send a test email' },
    { method: 'GET', path: '/api/private/tokens', resource: 'tokens', action: 'read', description: 'List API tokens' },
    { method: 'POST', path: '/api/private/tokens', resource: 'tokens', action: 'admin', description: 'Create an API token' },
    { method: 'PATCH', path: '/api/private/tokens/:id', resource: 'tokens', action: 'admin', description: 'Edit token name, permissions or expiry' },
    { method: 'POST', path: '/api/private/tokens/:id/reveal', resource: 'tokens', action: 'admin', description: 'Reveal (copy) an existing token' },
    { method: 'POST', path: '/api/private/tokens/:id/rotate', resource: 'tokens', action: 'admin', description: 'Rotate a token, old value stops working' },
    { method: 'DELETE', path: '/api/private/tokens/:id', resource: 'tokens', action: 'admin', description: 'Revoke a token' },
  ]
  for (const [name, c] of Object.entries(DATA_COLLECTIONS)) {
    list.push({ method: 'GET', path: `/api/private/data/${name}`, resource: c.resource, action: 'read', description: `List ${name}` })
    list.push({ method: 'GET', path: `/api/private/data/${name}/:id`, resource: c.resource, action: 'read', description: `Get one ${name} record by id` })
  }
  for (const [type, p] of Object.entries(COMMAND_PERMISSIONS)) {
    list.push({ method: 'POST', path: '/api/private/command', resource: p.resource, action: p.action, description: `Command: ${type} (body {version, command:{type:"${type}", ...}})` })
  }
  return list
}
export const API_ENDPOINTS: ApiEndpoint[] = buildEndpoints()
export function endpointsForPermissions(perms: ApiPermissions): ApiEndpoint[] {
  return API_ENDPOINTS.filter(e => hasPermission(perms, e.resource, e.action))
}
