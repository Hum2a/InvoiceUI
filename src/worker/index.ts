import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { secureHeaders } from 'hono/secure-headers'
import { z } from 'zod'
import { neon } from '@neondatabase/serverless'
import { Resend } from 'resend'
import { zipSync, strToU8 } from 'fflate'
import { auth } from './auth'
import { read, write, update, Conflict } from './store'
import { applyCommand, buildClientPortalView, buildClientStatement, calculateOverviewMetrics, commandSchema, getAttentionQueueItems, today, type OverviewPeriod, type Workspace } from '../shared/domain'
import { API_ENDPOINTS, API_RESOURCES, COMMAND_PERMISSIONS, DATA_COLLECTIONS, endpointsForPermissions, hasPermission, normalisePermissions, presetPermissions, type ApiAction, type ApiPermissions, type ApiResource } from '../shared/api-tokens'
import { authenticateToken, createToken, listTokens, revealToken, revokeToken, rotateToken, updateToken, type TokenAuth } from './tokens'
import { document, statementDocument } from './documents'
import { filename, filenameStatement } from '../shared/pdf'
import { deliver, scheduled } from './delivery'
import {
  renderDiagnosticsTestEmailHtml,
  renderDiagnosticsTestEmailText,
  renderInvoiceEmailHtml,
  renderInvoiceEmailText,
  renderReminderEmailHtml,
  renderReminderEmailText,
  renderMagicLinkEmailHtml,
  renderMagicLinkEmailText,
  formatSenderFrom,
  getDeliverabilityHeaders,
} from '../shared/emailTemplate'

const app=new Hono<{Bindings:Env;Variables:{owner:string;tokenAuth?:TokenAuth}}>()
app.use('*',secureHeaders())
app.use('/api/*',bodyLimit({maxSize:6_000_000,onError:c=>c.json({error:'Request is too large'},413)}))
app.use('/api/*',async(c,next)=>{c.header('Cache-Control','no-store');c.header('Referrer-Policy','no-referrer');c.header('X-Robots-Tag','noindex, nofollow');if(!['GET','HEAD','OPTIONS'].includes(c.req.method)&&!c.req.path.startsWith('/api/webhooks/')&&!c.req.path.startsWith('/api/public/portal/')&&!(c.req.header('Authorization')||'').startsWith('Bearer ')){const origin=c.req.header('Origin');const allowed=[c.env.APP_URL,'http://localhost:5173','http://127.0.0.1:5173','http://localhost:8787','http://127.0.0.1:8787'];if(!origin||!allowed.includes(origin))return c.json({error:'Untrusted request origin'},403)}await next()})
function resolveOrigin(c: { req: { header: (name: string) => string | undefined }; env: Env }): string {
  const origin = c.req.header('Origin');
  if (origin) return origin;
  const host = c.req.header('Host');
  if (host) {
    if (host.includes('localhost') || host.includes('127.0.0.1')) {
      return `http://${host}`;
    }
    return `https://${host}`;
  }
  return c.env.APP_URL;
}

function normalizeAuthHeaders(headers: Headers): Headers {
  const h = new Headers(headers);
  const cookie = h.get('cookie');
  if (cookie) {
    let extra = '';
    const secureMatch = cookie.match(/(?:^|;\s*)__Secure-better-auth\.session_token=([^;]+)/);
    const plainMatch = cookie.match(/(?:^|;\s*)better-auth\.session_token=([^;]+)/);
    if (plainMatch && !secureMatch) {
      extra += `; __Secure-better-auth.session_token=${plainMatch[1]}`;
    } else if (secureMatch && !plainMatch) {
      extra += `; better-auth.session_token=${secureMatch[1]}`;
    }
    if (extra) {
      h.set('cookie', cookie + extra);
    }
  }
  return h;
}

const configured=(env:Env)=>!!(env.DATABASE_URL&&env.BETTER_AUTH_SECRET)
app.get('/api/health',c=>c.json({ok:true}))
app.get('/api/config',c=>c.json({configured:configured(c.env),emailEnabled:!!c.env.RESEND_API_KEY}))
app.on(['GET','POST'],'/api/auth/*',async c=>{if(!configured(c.env))return c.json({error:'Authentication needs database and session configuration'},503);if(c.req.path.endsWith('/sign-in/magic-link')){if(!c.env.RESEND_API_KEY)return c.json({error:'Sign-in email is not configured yet'},503);const body=await c.req.raw.clone().json() as {email?:string};if(body.email?.toLowerCase()!==c.env.OWNER_EMAIL.toLowerCase())return c.json({status:true})}const origin=resolveOrigin(c);return auth(c.env,origin).handler(c.req.raw)})
app.post('/api/webhooks/resend',async c=>{if(!c.env.RESEND_WEBHOOK_SECRET)return c.json({error:'Webhook unavailable'},503);let event;try{event=new Resend(c.env.RESEND_API_KEY).webhooks.verify({payload:await c.req.text(),headers:{id:c.req.header('svix-id')??'',timestamp:c.req.header('svix-timestamp')??'',signature:c.req.header('svix-signature')??''},webhookSecret:c.env.RESEND_WEBHOOK_SECRET})}catch{return c.json({error:'Invalid signature'},400)}const sql=neon(c.env.DATABASE_URL);const data=event.data as unknown as Record<string,unknown>|undefined;if(!data)return c.json({ok:true});const emailId=(data.email_id??data.id) as string|undefined;if(!emailId)return c.json({ok:true});const [_,__,rows]=await sql.transaction([sql`SET LOCAL ROLE invoiceui_app`,sql`SELECT set_config('app.service_role', 'worker', true)`,sql`SELECT owner_id FROM invoice_workspaces WHERE data->'messages' @> ${JSON.stringify([{providerId:emailId}])}::jsonb`]) as [unknown, unknown, Array<{owner_id:string}>];for(const row of rows)await update(c.env,row.owner_id,w=>{for(const m of w.messages.filter(m=>m.providerId===emailId)){if(['email.bounced','email.complained'].includes(event.type))m.status='bounced';else if(event.type==='email.delivered'&&m.status!=='bounced')m.status='delivered';else if(event.type==='email.sent'&&['queued','sending'].includes(m.status))m.status='sent'}return w});return c.json({ok:true})})
app.get('/api/public/:owner/:token/:kind',async c=>{if(!configured(c.env))return c.json({error:'Unavailable'},503);const sql=neon(c.env.DATABASE_URL);const [_,__,rows]=await sql.transaction([sql`SET LOCAL ROLE invoiceui_app`,sql`SELECT set_config('app.service_role', 'worker', true)`,sql`SELECT data FROM invoice_workspaces WHERE owner_id=${c.req.param('owner')}`]) as [unknown, unknown, Array<{data:unknown}>];const row=rows[0];if(!row)return c.json({error:'Link unavailable'},404);const w=row.data as Workspace;const invoice=w.invoices.find(i=>i.share&&i.share.token===c.req.param('token')&&i.share.expires>=today(w.business.timezone)&&i.lifecycle==='issued');if(!invoice)return c.json({error:'Link expired or revoked'},404);const kind=c.req.param('kind');const breakdown=kind==='breakdown';const download=kind==='download'||c.req.query('download')==='true';const bytes=await document(c.env,c.req.param('owner'),w,invoice,breakdown);return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/pdf','Content-Disposition':`${download?'attachment':'inline'}; filename*=UTF-8''${encodeURIComponent(filename(invoice,breakdown))}`,'Cache-Control':'no-store, no-cache, must-revalidate, max-age=0','Pragma':'no-cache','X-Robots-Tag':'noindex, nofollow, noarchive','Referrer-Policy':'no-referrer'}})})
app.get('/api/public/portal/:owner/:token',async c=>{if(!configured(c.env))return c.json({error:'Unavailable'},503);const sql=neon(c.env.DATABASE_URL);const [_,__,rows]=await sql.transaction([sql`SET LOCAL ROLE invoiceui_app`,sql`SELECT set_config('app.service_role', 'worker', true)`,sql`SELECT data FROM invoice_workspaces WHERE owner_id=${c.req.param('owner')}`]) as [unknown, unknown, Array<{data:unknown}>];const row=rows[0];if(!row)return c.json({error:'Portal unavailable'},404);const w=row.data as Workspace;try{const portal=buildClientPortalView(w,c.req.param('token'));return c.json(portal)}catch(e){return c.json({error:e instanceof Error?e.message:'Portal unavailable'},404)}})
app.get('/api/public/portal/:owner/:token/invoices/:id/pdf',async c=>{if(!configured(c.env))return c.json({error:'Unavailable'},503);const sql=neon(c.env.DATABASE_URL);const [_,__,rows]=await sql.transaction([sql`SET LOCAL ROLE invoiceui_app`,sql`SELECT set_config('app.service_role', 'worker', true)`,sql`SELECT data FROM invoice_workspaces WHERE owner_id=${c.req.param('owner')}`]) as [unknown, unknown, Array<{data:unknown}>];const row=rows[0];if(!row)return c.json({error:'Portal unavailable'},404);const w=row.data as Workspace;const client=(w.clients||[]).find(c1=>c1.portal&&c1.portal.token===c.req.param('token'));if(!client||!client.portal||client.portal.expires<today(w.business.timezone)){return c.json({error:'Portal expired or revoked'},404)}if(client.portal.allowedInvoiceIds&&client.portal.allowedInvoiceIds.length>0){if(!client.portal.allowedInvoiceIds.includes(c.req.param('id'))){return c.json({error:'Invoice not authorized for this portal'},403)}}const invoice=(w.invoices||[]).find(i=>i.id===c.req.param('id')&&i.clientId===client.id&&i.lifecycle==='issued');if(!invoice)return c.json({error:'Invoice not found'},404);const breakdown=c.req.query('breakdown')==='true';const download=c.req.query('download')==='true';const bytes=await document(c.env,c.req.param('owner'),w,invoice,breakdown);return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/pdf','Content-Disposition':`${download?'attachment':'inline'}; filename*=UTF-8''${encodeURIComponent(filename(invoice,breakdown))}`,'Cache-Control':'no-store, no-cache, must-revalidate, max-age=0','Pragma':'no-cache','X-Robots-Tag':'noindex, nofollow, noarchive','Referrer-Policy':'no-referrer'}})})
app.get('/api/public/portal/:owner/:token/statement/pdf',async c=>{if(!configured(c.env))return c.json({error:'Unavailable'},503);const sql=neon(c.env.DATABASE_URL);const [_,__,rows]=await sql.transaction([sql`SET LOCAL ROLE invoiceui_app`,sql`SELECT set_config('app.service_role', 'worker', true)`,sql`SELECT data FROM invoice_workspaces WHERE owner_id=${c.req.param('owner')}`]) as [unknown, unknown, Array<{data:unknown}>];const row=rows[0];if(!row)return c.json({error:'Portal unavailable'},404);const w=row.data as Workspace;const client=(w.clients||[]).find(c1=>c1.portal&&c1.portal.token===c.req.param('token'));if(!client||!client.portal||client.portal.expires<today(w.business.timezone)){return c.json({error:'Portal expired or revoked'},404)}if(client.portal.allowStatements===false){return c.json({error:'Statements are not enabled for this portal'},403)}const day=today(w.business.timezone);const start=c.req.query('start')||`${day.slice(0,4)}-01-01`;const end=c.req.query('end')||day;const currency=client.currency||w.business.currency;const stmt=buildClientStatement(w,client.id,currency,start,end);const bytes=await statementDocument(c.env,c.req.param('owner'),w,stmt);return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/pdf','Content-Disposition':`inline; filename*=UTF-8''${encodeURIComponent(filenameStatement(stmt))}`,'Cache-Control':'no-store, no-cache, must-revalidate, max-age=0','Pragma':'no-cache','X-Robots-Tag':'noindex, nofollow, noarchive','Referrer-Policy':'no-referrer'}})})
app.post('/api/public/portal/:owner/:token/notice',async c=>{if(!configured(c.env))return c.json({error:'Unavailable'},503);const body=await c.req.json() as {date?:string;amount?:string;reference?:string;notes?:string};if(!body.date)return c.json({error:'Payment date is required'},400);const token=c.req.param('token');const owner=c.req.param('owner');const current=await read(c.env,owner);const client=(current.data.clients||[]).find(c1=>c1.portal&&c1.portal.token===token);if(!client)return c.json({error:'Portal link not found or revoked'},404);await update(c.env,owner,w=>{return applyCommand(w,{type:'recordClientPaymentNotice',clientId:client.id,token,notice:{id:crypto.randomUUID(),date:body.date!,amount:body.amount,reference:body.reference,notes:body.notes}})});return c.json({ok:true})})
app.use('/api/private/*',async(c,next)=>{if(!configured(c.env))return c.json({error:'Database and authentication are not configured'},503);const bearer=(c.req.header('Authorization')||'').replace(/^Bearer\s+/i,'');if(bearer){const tokenAuth=await authenticateToken(c.env,bearer);if(!tokenAuth)return c.json({error:'Invalid, expired or revoked API token'},401);c.set('owner',tokenAuth.owner);c.set('tokenAuth',tokenAuth);await next();return}const origin=resolveOrigin(c);const session=await auth(c.env,origin).api.getSession({headers:normalizeAuthHeaders(c.req.raw.headers)});if(!session||!session.user.emailVerified||session.user.email.toLowerCase()!==c.env.OWNER_EMAIL.toLowerCase())return c.json({error:'Sign in to continue'},401);c.set('owner',session.user.id);await next()})
function requirePerm(c:{get:(k:'tokenAuth')=>TokenAuth|undefined;json:(b:unknown,s?:number)=>Response},resource:ApiResource,action:ApiAction){const t=c.get('tokenAuth');if(t&&!hasPermission(t.permissions,resource,action))return c.json({error:`This token needs ${resource}:${action} permission`},403);return null}

app.get('/api/agent-guide',c=>c.json({name:'InvoiceUI agent API',base:c.env.APP_URL,auth:'Bearer token from Settings - API tokens & MCP. Same token works on /api/private/* and POST /api/mcp.',mcp:{url:'/api/mcp',tools:['invoiceui_whoami','invoiceui_list_endpoints','invoiceui_call_endpoint','invoiceui_agent_guide']},resources:API_RESOURCES,presets:{read:presetPermissions('read'),write:presetPermissions('write'),full:presetPermissions('full')},endpoints:API_ENDPOINTS,notes:['Read implies nothing extra; write implies read; admin implies write and read.','Commands: GET /api/private/workspace for version, then POST /api/private/command {version, command}. A 409 means reload and retry.','Sending email, sharing links, voiding, deleting, refunds and exports need admin on their area.']}))
app.post('/api/mcp',async c=>{
  if(!configured(c.env))return c.json({error:'Not configured'},503)
  const bearer=(c.req.header('Authorization')||'').replace(/^Bearer\s+/i,'')
  const tokenAuth=bearer?await authenticateToken(c.env,bearer):null
  if(!tokenAuth)return c.json({jsonrpc:'2.0',id:null,error:{code:-32001,message:'Invalid, expired or revoked API token'}},401)
  const body=await c.req.json().catch(()=>({})) as {id?:unknown;method?:string;params?:{name?:string;arguments?:Record<string,unknown>}}
  const reply=(result:unknown)=>c.json({jsonrpc:'2.0',id:body.id??null,result})
  const tool=(text:string,isError=false)=>reply({content:[{type:'text',text}],isError})
  if(body.method==='initialize')return reply({protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'invoiceui',version:'1.0.0'}})
  if(body.method==='notifications/initialized')return c.body(null,202)
  if(body.method==='ping')return reply({})
  const tools=[
    {name:'invoiceui_whoami',description:'Who this token is and what it can do',inputSchema:{type:'object',properties:{}}},
    {name:'invoiceui_list_endpoints',description:'Endpoints this token may call, with permissions',inputSchema:{type:'object',properties:{}}},
    {name:'invoiceui_agent_guide',description:'Full agent guide: resources, presets, endpoints, command notes',inputSchema:{type:'object',properties:{}}},
    {name:'invoiceui_call_endpoint',description:'Call an InvoiceUI API endpoint as this token. Path like /api/private/data/invoices or /api/private/command',inputSchema:{type:'object',properties:{method:{type:'string'},path:{type:'string'},body:{type:'object'}},required:['method','path']}},
  ]
  if(body.method==='tools/list')return reply({tools})
  if(body.method==='tools/call'){
    const name=body.params?.name;const args=body.params?.arguments||{}
    if(name==='invoiceui_whoami')return tool(JSON.stringify({owner:tokenAuth.owner,token:tokenAuth.name,permissions:normalisePermissions(tokenAuth.permissions),endpointCount:endpointsForPermissions(tokenAuth.permissions).length}))
    if(name==='invoiceui_list_endpoints')return tool(JSON.stringify(endpointsForPermissions(tokenAuth.permissions)))
    if(name==='invoiceui_agent_guide'){const r=await app.request('/api/agent-guide',{},c.env);return tool(await r.text())}
    if(name==='invoiceui_call_endpoint'){
      const method=String(args.method||'GET').toUpperCase();const path=String(args.path||'')
      if(!path.startsWith('/api/private/'))return tool('Path must start with /api/private/',true)
      const r=await app.request(path,{method,headers:{Authorization:`Bearer ${bearer}`,'Content-Type':'application/json'},body:method==='GET'||method==='HEAD'?undefined:JSON.stringify(args.body||{})},c.env,c.executionCtx)
      const text=await r.text()
      return tool(JSON.stringify({status:r.status,body:text.slice(0,100000)}),!r.ok)
    }
    return tool(`Unknown tool ${name}`,true)
  }
  return c.json({jsonrpc:'2.0',id:body.id??null,error:{code:-32601,message:'Method not found'}},404)
})
app.get('/api/private/whoami',c=>{const t=c.get('tokenAuth');return c.json({owner:c.get('owner'),auth:t?'token':'session',token:t?.name??null,permissions:t?normalisePermissions(t.permissions):presetPermissions('full'),endpointCount:t?endpointsForPermissions(t.permissions).length:API_ENDPOINTS.length})})
app.get('/api/private/overview',async c=>{const denied=requirePerm(c,'overview','read');if(denied)return denied;const w=await read(c.env,c.get('owner'));const period=(c.req.query('period')||'all') as OverviewPeriod;return c.json(calculateOverviewMetrics(w.data,{period,startDate:c.req.query('start')||'',endDate:c.req.query('end')||'',asOfDate:today(w.data.business.timezone)}))})
app.get('/api/private/attention',async c=>{const denied=requirePerm(c,'overview','read');if(denied)return denied;const w=await read(c.env,c.get('owner'));return c.json({items:getAttentionQueueItems(w.data)})})
app.get('/api/private/data/:collection',async c=>{const col=DATA_COLLECTIONS[c.req.param('collection')];if(!col)return c.json({error:'Unknown collection'},404);const denied=requirePerm(c,col.resource,'read');if(denied)return denied;const w=await read(c.env,c.get('owner'));return c.json({version:w.version,items:(w.data as unknown as Record<string,unknown>)[col.key]??[]})})
app.get('/api/private/data/:collection/:id',async c=>{const col=DATA_COLLECTIONS[c.req.param('collection')];if(!col)return c.json({error:'Unknown collection'},404);const denied=requirePerm(c,col.resource,'read');if(denied)return denied;const w=await read(c.env,c.get('owner'));const value=(w.data as unknown as Record<string,unknown>)[col.key];const item=Array.isArray(value)?value.find((x:{id?:string})=>x&&x.id===c.req.param('id')):value;if(!item)return c.json({error:'Not found'},404);return c.json({version:w.version,item})})
const tokenInput=z.object({name:z.string().min(1).max(80),permissions:z.unknown().optional(),preset:z.enum(['read','write','full']).optional(),expiresAt:z.string().nullable().optional()})
const publicToken=(t:Awaited<ReturnType<typeof listTokens>>[number])=>({id:t.id,name:t.name,prefix:t.token_prefix,permissions:normalisePermissions(t.permissions),expiresAt:t.expires_at,lastUsedAt:t.last_used_at,revokedAt:t.revoked_at,createdAt:t.created_at,endpointCount:endpointsForPermissions(t.permissions).length})
app.get('/api/private/tokens',async c=>{const denied=requirePerm(c,'tokens','read');if(denied)return denied;return c.json({tokens:(await listTokens(c.env,c.get('owner'))).map(publicToken),resources:API_RESOURCES})})
app.post('/api/private/tokens',async c=>{const denied=requirePerm(c,'tokens','admin');if(denied)return denied;const body=tokenInput.parse(await c.req.json());const {row,token}=await createToken(c.env,c.get('owner'),{name:body.name,permissions:body.permissions??presetPermissions(body.preset||'write'),expiresAt:body.expiresAt??null});return c.json({token:publicToken(row),value:token})})
app.patch('/api/private/tokens/:id',async c=>{const denied=requirePerm(c,'tokens','admin');if(denied)return denied;const body=z.object({name:z.string().min(1).max(80).optional(),permissions:z.unknown().optional(),expiresAt:z.string().nullable().optional()}).parse(await c.req.json());const row=await updateToken(c.env,c.get('owner'),c.req.param('id'),body);if(!row)return c.json({error:'Token not found'},404);return c.json({token:publicToken(row)})})
app.post('/api/private/tokens/:id/reveal',async c=>{const denied=requirePerm(c,'tokens','admin');if(denied)return denied;const value=await revealToken(c.env,c.get('owner'),c.req.param('id'));if(!value)return c.json({error:'Token not found'},404);return c.json({value})})
app.post('/api/private/tokens/:id/rotate',async c=>{const denied=requirePerm(c,'tokens','admin');if(denied)return denied;const value=await rotateToken(c.env,c.get('owner'),c.req.param('id'));if(!value)return c.json({error:'Token not found'},404);return c.json({value})})
app.delete('/api/private/tokens/:id',async c=>{const denied=requirePerm(c,'tokens','admin');if(denied)return denied;if(!await revokeToken(c.env,c.get('owner'),c.req.param('id')))return c.json({error:'Token not found'},404);return c.json({ok:true})})
app.get('/api/private/workspace',async c=>{const denied=requirePerm(c,'data','read');if(denied)return denied;return c.json({...await read(c.env,c.get('owner')),owner:c.get('owner')})})
app.post('/api/private/command',async c=>{const body=z.object({version:z.number().int().min(0),command:commandSchema}).parse(await c.req.json());const perm=COMMAND_PERMISSIONS[body.command.type];if(!perm)return c.json({error:`Unknown command ${body.command.type}`},400);const denied=requirePerm(c,perm.resource,perm.action);if(denied)return denied;const current=await read(c.env,c.get('owner'));if(current.version!==body.version)throw new Conflict('Newer changes exist. Reload or recover your draft.');if(body.command.type==='business'&&body.command.value.logo){if(!/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(body.command.value.logo))return c.json({error:'Use a PNG or JPEG logo'},400);if(c.env.DOCUMENTS){const mime=body.command.value.logo.startsWith('data:image/png')?'image/png':'image/jpeg';const ext=mime==='image/png'?'png':'jpg';const rawData=body.command.value.logo.split(',')[1];const bytes=Uint8Array.from(atob(rawData),x=>x.charCodeAt(0));c.executionCtx?.waitUntil?.(c.env.DOCUMENTS.put(`${c.get('owner')}/logo.${ext}`,bytes,{httpMetadata:{contentType:mime}}))}}if(body.command.type==='send'&&!c.env.RESEND_API_KEY)return c.json({error:'Email sending is not configured. Your draft is saved.'},503);const data=applyCommand(current.data,body.command);const saved=await write(c.env,c.get('owner'),current.version,data);if(body.command.type==='send'){const id=body.command.id;c.executionCtx.waitUntil(deliver(c.env,c.get('owner'),id))}return c.json(saved)})
app.get('/api/private/logo',async c=>{const denied=requirePerm(c,'business','read');if(denied)return denied;if(!c.env.DOCUMENTS)return c.json({error:'Document storage not configured'},503);const png=await c.env.DOCUMENTS.get(`${c.get('owner')}/logo.png`);if(png)return new Response(await png.arrayBuffer(),{headers:{'Content-Type':'image/png','Cache-Control':'private, max-age=3600'}});const jpg=await c.env.DOCUMENTS.get(`${c.get('owner')}/logo.jpg`);if(jpg)return new Response(await jpg.arrayBuffer(),{headers:{'Content-Type':'image/jpeg','Cache-Control':'private, max-age=3600'}});return c.json({error:'No logo uploaded'},404)})
app.get('/api/private/invoices/:id/pdf',async c=>{const denied=requirePerm(c,'invoices','read');if(denied)return denied;const w=await read(c.env,c.get('owner'));const i=w.data.invoices.find(i=>i.id===c.req.param('id'));if(!i)return c.json({error:'Invoice not found'},404);const breakdown=c.req.query('breakdown')==='true';const bytes=await document(c.env,c.get('owner'),w.data,i,breakdown);return new Response(new Uint8Array(bytes),{headers:{'Content-Type':'application/pdf','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(filename(i,breakdown))}`,'Cache-Control':'no-store'}})})
app.get('/api/private/export',async c=>{const denied=requirePerm(c,'data','admin');if(denied)return denied;const w=await read(c.env,c.get('owner'));if(c.req.query('format')!=='zip')return c.json({format:'invoiceui-backup',schemaVersion:1,exportedAt:new Date().toISOString(),...w});const files:Record<string,Uint8Array>={'workspace.json':strToU8(JSON.stringify({format:'invoiceui-backup',schemaVersion:1,...w},null,2))};let size=files['workspace.json'].length;for(const i of w.data.invoices.filter(i=>i.issuedAt)){for(const breakdown of i.breakdown?[false,true]:[false]){const bytes=await document(c.env,c.get('owner'),w.data,i,breakdown);size+=bytes.length;if(size>40_000_000)return c.json({error:'PDF archive exceeds 40MB; export JSON and download PDFs individually'},413);files[`${i.id}/${filename(i,breakdown)}`]=bytes}}return new Response(zipSync(files),{headers:{'Content-Type':'application/zip','Content-Disposition':'attachment; filename="InvoiceUI-backup.zip"','Cache-Control':'no-store'}})})
app.post('/api/private/dev/test-email',async c=>{const denied=requirePerm(c,'delivery','admin');if(denied)return denied;
  if(!c.env.RESEND_API_KEY){
    return c.json({error:'Resend API key is not configured on this environment (RESEND_API_KEY is missing).'},503);
  }
  const body=(await c.req.json().catch(()=>({}))) as {
    to?:string;
    scenario?:'smoke'|'invoice'|'reminder'|'magic-link';
    customNote?:string;
  };
  const targetEmail=(body.to?.trim()||c.env.OWNER_EMAIL).toLowerCase();
  const scenario=body.scenario||'smoke';
  const customNote=body.customNote?.trim()||undefined;

  const current=await read(c.env,c.get('owner'));
  const biz=current.data.business;
  const sampleInvoice=current.data.invoices[0]||{
    id:'demo-sample',
    number:`${biz.prefix||'INV'}-SAMPLE-01`,
    clientId:'sample',
    projectId:'',
    client:{id:'sample',name:'Acme Test Client',email:targetEmail,address:'123 Test Street\nLondon\nEC1A 1BB'},
    issueDate:today(biz.timezone),
    dueDate:today(biz.timezone),
    currency:biz.currency||'GBP',
    lines:[
      {id:'1',description:'Sample Development Deliverable',quantity:1,rate:'450.00',unit:'unit'},
      {id:'2',description:'Email Infrastructure Verification',quantity:2,rate:'75.00',unit:'hour'}
    ],
    notes:'Payment due within 14 days.',
    terms:14,
    tax:0,
    deposit:'0',
    discount:'0',
    payments:[],
    history:[],
    reminder:{enabled:false,days:7},
    lifecycle:'issued',
    created:new Date().toISOString(),
    updated:new Date().toISOString(),
  };

  const senderFrom=formatSenderFrom(`${biz.name||'InvoiceUI'} Test`,c.env.EMAIL_FROM);
  let subject=`[Test] InvoiceUI Email Deliverability (${scenario})`;
  let html='';
  let text='';
  const deliverabilityHeaders=getDeliverabilityHeaders({
    ownerId:c.get('owner'),
    kind:scenario==='smoke'?'diagnostics':(scenario as any),
    messageId:crypto.randomUUID(),
    invoiceNumber:sampleInvoice.number,
    unsubscribeEmail:biz.email||c.env.OWNER_EMAIL,
  });

  const startTime=Date.now();

  if(scenario==='smoke'){
    subject=`[Test Smoke] InvoiceUI Outbound Deliverability Check`;
    html=renderDiagnosticsTestEmailHtml({
      recipient:targetEmail,
      scenario:'smoke',
      appUrl:c.env.APP_URL,
      senderFrom,
      note:customNote,
      businessName:biz.name||'InvoiceUI Workspace',
    });
    text=renderDiagnosticsTestEmailText({
      recipient:targetEmail,
      scenario:'smoke',
      appUrl:c.env.APP_URL,
      senderFrom,
      note:customNote,
      businessName:biz.name||'InvoiceUI Workspace',
    });
  }else if(scenario==='invoice'){
    subject=`[Test Invoice] ${sampleInvoice.number} from ${biz.name||'InvoiceUI'}`;
    html=renderInvoiceEmailHtml({
      invoice:sampleInvoice as any,
      business:biz,
      client:sampleInvoice.client as any,
      message:{
        kind:'invoice',
        subject,
        body:customNote||`Hi there,\n\nThis is a test invoice email sent via the developer tools to verify deliverability and HTML styling in your inbox.\n\nKind regards,\n${biz.name||'The Team'}`,
      },
      appUrl:c.env.APP_URL,
    });
    text=renderInvoiceEmailText({
      invoice:sampleInvoice as any,
      business:biz,
      client:sampleInvoice.client as any,
      message:{
        kind:'invoice',
        subject,
        body:customNote||`Hi there,\n\nThis is a test invoice email sent via the developer tools.`,
      },
    });
  }else if(scenario==='reminder'){
    subject=`[Test Reminder] Overdue Payment: ${sampleInvoice.number}`;
    html=renderReminderEmailHtml({
      invoice:sampleInvoice as any,
      business:biz,
      client:sampleInvoice.client as any,
      appUrl:c.env.APP_URL,
    });
    text=renderReminderEmailText({
      invoice:sampleInvoice as any,
      business:biz,
      client:sampleInvoice.client as any,
    });
  }else if(scenario==='magic-link'){
    subject=`[Test Auth] Sign in to InvoiceUI (Diagnostics Preview)`;
    html=renderMagicLinkEmailHtml({
      email:targetEmail,
      url:`${c.env.APP_URL}/?test_auth_preview=true`,
      appUrl:c.env.APP_URL,
      expiresInMinutes:10,
    });
    text=renderMagicLinkEmailText({
      email:targetEmail,
      url:`${c.env.APP_URL}/?test_auth_preview=true`,
      expiresInMinutes:10,
    });
  }

  const {data,error}=await new Resend(c.env.RESEND_API_KEY).emails.send({
    from:senderFrom,
    to:targetEmail,
    replyTo:biz.email||c.env.OWNER_EMAIL,
    subject,
    html,
    text,
    headers:deliverabilityHeaders,
  });

  const latencyMs=Date.now()-startTime;

  if(error){
    return c.json({
      ok:false,
      error:error.message||'Email provider rejected the test send',
      diagnostic:{
        targetEmail,
        senderFrom,
        scenario,
        latencyMs,
        headers:deliverabilityHeaders,
        suggestion:error.message?.toLowerCase().includes('domain')
          ?'The sending domain may not be verified in Resend yet. Check DNS SPF/DKIM records at resend.com/domains.'
          :error.message?.toLowerCase().includes('key')
          ?'Check your RESEND_API_KEY in Cloudflare Worker secrets.'
          :'Check Resend dashboard logs for detailed dispatch rejection reasons.',
      }
    },400);
  }

  return c.json({
    ok:true,
    id:data?.id,
    to:targetEmail,
    from:senderFrom,
    subject,
    scenario,
    headers:deliverabilityHeaders,
    latencyMs,
    timestamp:new Date().toISOString(),
  });
})
app.notFound(c=>c.json({error:'Route not found'},404))
app.onError((error,c)=>{if(error instanceof Conflict)return c.json({error:error.message},409);if(error instanceof z.ZodError)return c.json({error:error.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('; ')},400);console.error(JSON.stringify({event:'api_error',path:c.req.path,name:error.name}));return c.json({error:error.message.startsWith('This')?error.message:'The request could not be completed. Check the data or try again.'},400)})
export { app }
export default {fetch:app.fetch,scheduled:async(_event:ScheduledController,env:Env)=>{await scheduled(env)}} satisfies ExportedHandler<Env>
