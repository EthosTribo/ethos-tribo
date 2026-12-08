import express from 'express'
import bcrypt from 'bcryptjs'
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createAuthClient, result, rpc, supabase } from './db.js'
import { isValidModalityName, modalityDistance, normalizeModality, withCounts } from './event-utils.js'
import { normalizeLocation } from './location-utils.js'
import { isValidPersonPassword } from '../shared/person-password-utils.js'
import { hasRequiredTermsConsent } from './terms-utils.js'
import { inspectPaymentProof, safePaymentFileName, validatePaymentProofBatch } from './payment-file-utils.js'
import { MAX_PAYMENT_PROOF_FILES } from '../shared/payment-proof-limits.js'
import { inspectEventImage } from './event-image-utils.js'
import { MAX_EVENT_IMAGE_BYTES, MAX_EVENT_NOTES_LENGTH } from '../shared/event-image-limits.js'
import { hasFirstAndLastName } from '../shared/person-name-utils.js'
import { errorDetails, log } from './logger.js'

const app = express()
const port = Number(process.env.PORT || 3001)
const production = process.env.NODE_ENV === 'production'
const appUrl = process.env.APP_URL || 'http://localhost:5173'
const configuredOrigin = production ? '' : new URL(appUrl).origin
const SESSION_DAYS = 365
const REPORT_WARNING_THRESHOLD = 5000
const PAYMENT_PROOF_BUCKET = 'payment-proofs'
const PAYMENT_PROOF_URL_TTL_SECONDS = 300
const EVENT_IMAGE_BUCKET = 'event-images'
const EVENT_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp'])
function requestPath(req) {
  const route = req.route?.path
  if (route) return `${req.baseUrl}${Array.isArray(route) ? route[0] : route}`
  return req.originalUrl.split('?')[0].replace(/(\/api\/invitations\/)[^/]+/i, '$1:token')
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '/:id')
}

function errorCodeFor(status) {
  if (status === 401) return 'UNAUTHENTICATED'
  if (status === 403) return 'FORBIDDEN'
  if (status === 404) return 'RESOURCE_NOT_FOUND'
  if (status === 405) return 'METHOD_NOT_ALLOWED'
  if (status === 409) return 'CONFLICT'
  if (status === 422) return 'VALIDATION_ERROR'
  if (status === 429) return 'TOO_MANY_REQUESTS'
  return 'INTERNAL_ERROR'
}

app.disable('x-powered-by')
app.set('trust proxy', production ? 1 : false)
app.use((req, res, next) => {
  const requestId = randomUUID()
  const startedAt = process.hrtime.bigint()
  req.requestId = requestId
  res.setHeader('X-Request-Id', requestId)
  res.on('finish', () => {
    const status = res.statusCode
    log(status >= 400 ? 'error' : 'info', 'http.request', {
      requestId,
      method: req.method,
      path: requestPath(req),
      ...(req.logRouteParams ? { routeParams: req.logRouteParams } : {}),
      status,
      ...(status >= 400 ? {
        errorCode: res.locals.apiErrorCode || errorCodeFor(status),
        ...(res.locals.apiErrorMessage
          ? { errorMessage: errorDetails(new Error(res.locals.apiErrorMessage)).errorMessage }
          : {})
      } : {}),
      durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6
    })
  })
  next()
})
app.param('id', (req, _res, next, id) => {
  req.logRouteParams = { ...req.logRouteParams, id }
  next()
})
app.param('token', (req, _res, next) => {
  req.logRouteParams = { ...req.logRouteParams, token: '[redacted]' }
  next()
})
app.use(express.json({ limit: '32kb' }))
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()')
  if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob: https://*.supabase.co https://maps.googleapis.com https://mapsresources-pa.googleapis.com https://maps.gstatic.com; style-src 'self' 'unsafe-inline' https://maps.googleapis.com https://maps.gstatic.com https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-eval' https://maps.googleapis.com https://maps.gstatic.com; connect-src 'self' https://*.supabase.co https://maps.googleapis.com https://mapsresources-pa.googleapis.com https://places.googleapis.com https://maps.gstatic.com; frame-src 'self' blob: https://*.supabase.co; object-src 'none'; base-uri 'self'; frame-ancestors 'none'")
  const origin = req.get('origin')
  if (origin) {
    let requestOrigin
    try {
      requestOrigin = new URL(origin)
    } catch {
      return fail(res, 403, 'Origem não permitida.')
    }

    const isLocalDevelopmentOrigin = !production &&
      requestOrigin.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(requestOrigin.hostname)
    const expectedOrigin = production ? `${req.protocol}://${req.get('host')}` : configuredOrigin
    if (requestOrigin.origin !== expectedOrigin && !isLocalDevelopmentOrigin) {
      return fail(res, 403, 'Origem não permitida.')
    }
  }
  next()
})

const now = () => new Date().toISOString()
const logRequest = (req, event, fields = {}, level = 'info') => log(level, event, { requestId: req.requestId, ...fields })
const hash = (value) => createHash('sha256').update(value).digest('hex')
const token = () => randomBytes(32).toString('base64url')
const fail = (res, status, message, code, details) => {
  const normalizedStatus = status === 400 ? 422 : status
  const errorCode = code || errorCodeFor(normalizedStatus)
  res.locals.apiErrorCode = errorCode
  res.locals.apiErrorMessage = message
  return res.status(normalizedStatus).json({
    error: { code: errorCode, message, ...(details ? { details } : {}) },
    requestId: res.getHeader('X-Request-Id')
  })
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)
const normalizeTime = (value) => {
  const time = String(value || '')
  return /^([01]\d|2[0-3]):[0-5]\d(?::00)?$/.test(time) ? time.slice(0, 5) : ''
}
const cookies = (header = '') => Object.fromEntries(header.split(';').map((part) => part.trim().split('=').map(decodeURIComponent)).filter((part) => part.length === 2))
const cookieOptions = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${production ? '; Secure' : ''}`
const normalizePhone = (value) => {
  const digits = String(value || '').replace(/\D/g, '')
  if (digits.length < 10 || digits.length > 13) return ''
  return digits.startsWith('55') ? digits : `55${digits}`
}
const money = (value) => Math.round(Number(value) * 100)
const recordAudit = async (actorKind, actorId, action, targetKind, targetId, details = {}) =>
  result(supabase.from('audit').insert({
    actor_kind: actorKind, actor_id: actorId || null, action, target_kind: targetKind,
    target_id: targetId || null, details
  }))

function localDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(date)
}

function dateAtLocalTime(date, time) {
  const result = new Date(`${date}T${time}:00-03:00`)
  return Number.isNaN(result.getTime()) ? null : result
}

function nextWeekday(weekday, from = new Date()) {
  const today = localDate(from)
  const date = new Date(`${today}T12:00:00-03:00`)
  let delta = (weekday - date.getDay() + 7) % 7
  if (delta === 0) delta = 7
  date.setDate(date.getDate() + delta)
  return localDate(date)
}

function occurrenceTimes(date, startTime, endTime) {
  const startsAt = dateAtLocalTime(date, startTime)
  let endsAt = dateAtLocalTime(date, endTime)
  if (!startsAt || !endsAt) return null
  if (endsAt <= startsAt) endsAt = new Date(endsAt.getTime() + 86400000)
  return { starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString() }
}

async function setting(key) {
  const row = await result(supabase.from('settings').select('value').eq('key', key).maybeSingle())
  return row?.value || ''
}

async function paymentDefaults() {
  const keys = [
    'owner_whatsapp', 'default_pix', 'pix_recipient_name', 'pix_recipient_city', 'payment_reservation_minutes',
    'proof_retention_days', 'proof_resubmit_hours'
  ]
  const rows = await result(supabase.from('settings').select('key,value').in('key', keys))
  const values = new Map(rows.map(row => [row.key, row.value]))
  const positiveInteger = (key, fallback) => {
    const value = Number(values.get(key))
    return Number.isInteger(value) && value > 0 ? value : fallback
  }
  return {
    ownerWhatsapp: values.get('owner_whatsapp') || '',
    defaultPix: values.get('default_pix') || '',
    recipientName: values.get('pix_recipient_name') || '',
    recipientCity: values.get('pix_recipient_city') || '',
    reservationMinutes: positiveInteger('payment_reservation_minutes', 10),
    retentionDays: positiveInteger('proof_retention_days', 90),
    resubmitHours: positiveInteger('proof_resubmit_hours', 72)
  }
}

async function activeTerms() {
  return result(supabase.from('terms_versions')
    .select('version,terms_text,image_terms_text,effective_at')
    .eq('active', true)
    .maybeSingle())
}

async function recordTermsAcceptance(personId, termsVersion, source) {
  await result(supabase.from('person_terms_acceptances').insert({
    person_id: personId,
    terms_version: termsVersion,
    terms_accepted: true,
    image_authorization: true,
    source
  }))
}

async function writeSession(res, personId = null, organizerId = null) {
  const rawToken = token()
  const { error } = await supabase.from('sessions').insert({
    token_hash: hash(rawToken),
    kind: organizerId ? 'organizer' : 'person',
    person_id: personId,
    organizer_id: organizerId,
    expires_at: new Date(Date.now() + SESSION_DAYS * 86400000).toISOString()
  })
  if (error) throw new Error(error.message)
  res.setHeader('Set-Cookie', `ethos_session=${encodeURIComponent(rawToken)}; ${cookieOptions}`)
}

async function auth(req, res, next) {
  try {
    const rawToken = cookies(req.headers.cookie).ethos_session
    if (!rawToken) return fail(res, 401, 'Entre para continuar.')
    const session = await result(supabase.from('sessions').select('*').eq('token_hash', hash(rawToken)).maybeSingle())
    if (!session || session.expires_at <= now()) {
      if (session) await result(supabase.from('sessions').delete().eq('token_hash', session.token_hash))
      return fail(res, 401, 'Sua sessão expirou. Entre novamente.')
    }

    const isPerson = session.kind === 'person'
    const subjectId = isPerson ? session.person_id : session.organizer_id
    const subject = isPerson
      ? await result(supabase.from('people').select('id,name,phone,pin_reset_required').eq('id', subjectId).maybeSingle())
      : await result(supabase.from('organizers').select('id,user_id,name,email,role,active').eq('id', subjectId).maybeSingle())
    if (!subject || (!isPerson && !subject.active)) {
      await result(supabase.from('sessions').delete().eq('token_hash', session.token_hash))
      return fail(res, 401, 'Sua sessão não está mais ativa.')
    }
    req.user = { ...subject, kind: isPerson ? 'person' : 'organizer' }
    next()
  } catch (error) { next(error) }
}

const requirePerson = (req, res, next) => req.user?.kind === 'person' ? next() : fail(res, 403, 'Acesso exclusivo para participantes.')
const requireOrganizer = (req, res, next) => req.user?.kind === 'organizer' ? next() : fail(res, 403, 'Acesso exclusivo para organizadores.')
const requireOwner = (req, res, next) => req.user?.kind === 'organizer' && req.user.role === 'owner' ? next() : fail(res, 403, 'Esta ação é exclusiva do owner.')

const loginKeys = (identity, ip) => [hash(identity), hash(`${identity}:${ip}`)]
async function loginIsBlocked(keys) {
  const rows = await result(supabase.from('login_attempts').select('blocked_until').in('attempt_key', keys))
  return rows.some((row) => row.blocked_until && row.blocked_until > now())
}
const recordBadLogin = (keys) => rpc('record_login_failure', { p_attempt_keys: keys })
const clearBadLogin = (keys) => rpc('clear_login_failures', { p_attempt_keys: keys })

app.get('/api/health', wrap(async (req, res) => {
  const schemaQuery = (table, columns) => supabase.from(table).select(columns, { head: true }).limit(0)
  const schemaChecks = [
    { name: 'settings', query: schemaQuery('settings', 'key,value') },
    { name: 'modalities', query: schemaQuery('modalities', 'id,name,slug,archived_at') },
    { name: 'events', query: schemaQuery('events', 'id,modality_id,location_place_id,payment_reservation_minutes,proof_retention_days,proof_resubmit_hours') },
    { name: 'occurrences', query: schemaQuery('occurrences', 'id,event_id,starts_at,ends_at,location_place_id,payment_reservation_minutes,proof_retention_days,proof_resubmit_hours') },
    { name: 'occurrence_event_modality_join', query: supabase.from('occurrences')
      .select('id,events!inner(id,modality_id,modalities!inner(id,archived_at))', { head: true }).limit(0) },
    { name: 'registrations', query: schemaQuery('registrations', 'id,occurrence_id,person_id,situation,payment,wait_position,notice_seen,promoted_at,created_at') },
    { name: 'payment_reservations', query: schemaQuery('payment_reservations', 'id,occurrence_id,person_id,status,expires_at') },
    { name: 'payment_uploads', query: schemaQuery('payment_uploads', 'id,occurrence_id,person_id,storage_path,status,expires_at') },
    { name: 'payment_proofs', query: schemaQuery('payment_proofs', 'id,registration_id,storage_path,status,sha256,comment,refusal_reason,resubmit_until,duplicate_hash') },
    { name: 'people', query: schemaQuery('people', 'id,name,phone') },
    { name: 'sessions', query: schemaQuery('sessions', 'token_hash,kind,person_id,organizer_id,expires_at') },
    { name: 'organizers', query: schemaQuery('organizers', 'id,user_id,name,email,role,active') },
    { name: 'invitations', query: schemaQuery('invitations', 'id,email,role,token_hash,expires_at,used_at,cancelled_at') },
    { name: 'audit', query: schemaQuery('audit', 'id,actor_kind,actor_id,action,target_kind,target_id,details,created_at') },
    { name: 'terms_versions', query: schemaQuery('terms_versions', 'version,terms_text,image_terms_text,effective_at,active') },
    { name: 'person_terms_acceptances', query: schemaQuery('person_terms_acceptances', 'id,person_id,terms_version,terms_accepted,image_authorization,source,accepted_at') }
  ]
  const results = await Promise.all(schemaChecks.map(async ({ name, query }) => ({
    name,
    ...await query
  })))
  const checks = Object.fromEntries(results.map(({ name, error }) => [name, error ? 'error' : 'ok']))
  const failed = results.filter(({ error }) => error)
  if (failed.length) {
    for (const { name, error } of failed) {
      log('error', 'health.schema_check.failed', {
        requestId: req.requestId,
        query: name,
        ...errorDetails(error)
      })
    }
    return fail(res, 503, 'Não foi possível conectar ao Supabase. Confira a configuração do servidor.',
      'SERVICE_UNAVAILABLE', { database: 'supabase', checks })
  }
  res.json({ ok: true, database: 'supabase', checks })
}))
app.get('/api/terms/current', wrap(async (_req, res) => {
  const [terms, ownerWhatsapp] = await Promise.all([
    activeTerms(),
    setting('owner_whatsapp')
  ])
  if (!terms) return fail(res, 503, 'Os termos vigentes ainda não estão configurados.', 'SERVICE_UNAVAILABLE')
  res.setHeader('Cache-Control', 'public, max-age=300')
  res.json({ terms, ownerWhatsapp })
}))
app.get('/api/me', (req, res, next) => {
  if (!cookies(req.headers.cookie).ethos_session) return res.json({ user: null })
  auth(req, res, () => {
    const { id, name, kind, phone, email, role, pin_reset_required } = req.user
    res.json({ user: kind === 'person'
      ? { id, name, phone, kind, pinResetRequired: Boolean(pin_reset_required) }
      : { id, name, email, role, kind } })
  })
})

app.post('/api/logout', auth, wrap(async (req, res) => {
  const rawToken = cookies(req.headers.cookie).ethos_session
  await result(supabase.from('sessions').delete().eq('token_hash', hash(rawToken)))
  res.setHeader('Set-Cookie', `ethos_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${production ? '; Secure' : ''}`)
  res.json({ ok: true })
}))

app.post('/api/signup', wrap(async (req, res) => {
  const name = String(req.body.name || '').trim()
  const phone = normalizePhone(req.body.phone)
  const password = req.body.password ?? req.body.pin
  if (!hasRequiredTermsConsent(req.body)) {
    return fail(res, 422, 'Leia e aceite os Termos de uso e autorize o uso de imagem para criar seu cadastro.', 'CONSENT_REQUIRED')
  }
  if (!hasFirstAndLastName(name)) {
    return fail(res, 400, 'Informe seu nome e sobrenome para criar o cadastro.')
  }
  if (name.length < 2 || name.length > 100 || !phone || !isValidPersonPassword(password)) {
    return fail(res, 400, 'Confira o nome, telefone e senha. A senha deve ter pelo menos 6 caracteres, não pode ser apenas espaços e deve usar no máximo 72 bytes.')
  }
  const terms = await activeTerms()
  if (!terms) return fail(res, 503, 'Os termos vigentes ainda não estão configurados.', 'SERVICE_UNAVAILABLE')
  let person
  try {
    const people = await rpc('create_person_with_terms', {
      p_name: name,
      p_phone: phone,
      p_pin_hash: await bcrypt.hash(password, 12),
      p_terms_version: terms.version,
      p_terms_accepted: true,
      p_image_authorization: true
    })
    person = people[0]
  } catch (error) {
    if (error.code === '23505') {
      return fail(res, 409, 'Não foi possível criar o cadastro. Confira os dados ou entre com seu telefone e senha.')
    }
    throw error
  }
  if (!person) throw new Error('O cadastro não retornou os dados da pessoa criada.')
  await writeSession(res, person.id)
  logRequest(req, 'person.signup.completed', { termsVersion: terms.version })
  res.status(201).json({ user: { ...person, kind: 'person' } })
}))

app.post('/api/login', wrap(async (req, res) => {
  if (!hasRequiredTermsConsent(req.body)) {
    return fail(res, 422, 'Leia e aceite os Termos de uso e autorize o uso de imagem para entrar.', 'CONSENT_REQUIRED')
  }
  const password = req.body.password ?? req.body.pin
  if (!isValidPersonPassword(password)) {
    return fail(res, 400, 'Informe uma senha válida (mínimo 6 caracteres, não apenas espaços e máximo de 72 bytes).')
  }
  const phone = normalizePhone(req.body.phone)
  const keys = loginKeys(`person:${phone}`, req.ip)
  if (await loginIsBlocked(keys)) return fail(res, 429, 'Muitas tentativas. Tente novamente em 10 minutos.')
  const person = phone && await result(supabase.from('people').select('*').eq('phone', phone).maybeSingle())
  if (!person || !(await bcrypt.compare(password, person.pin_hash))) {
    if (await recordBadLogin(keys)) return fail(res, 429, 'Muitas tentativas. Tente novamente em 10 minutos.')
    logRequest(req, 'person.login.rejected')
    return fail(res, 401, 'Não encontramos esse cadastro, confira os dados.')
  }
  await clearBadLogin(keys)
  const terms = await activeTerms()
  if (!terms) return fail(res, 503, 'Os termos vigentes ainda não estão configurados.', 'SERVICE_UNAVAILABLE')
  await recordTermsAcceptance(person.id, terms.version, 'login')
  await result(supabase.from('people').update({ last_seen: now() }).eq('id', person.id))
  await writeSession(res, person.id)
  logRequest(req, 'person.login.completed', { termsVersion: terms.version })
  res.json({ user: { id: person.id, name: person.name, phone: person.phone, kind: 'person', pinResetRequired: person.pin_reset_required } })
}))

app.post('/api/organizer/login', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase()
  const keys = loginKeys(`organizer:${email}`, req.ip)
  if (await loginIsBlocked(keys)) return fail(res, 429, 'Muitas tentativas. Tente novamente em 10 minutos.')
  const authClient = createAuthClient()
  const { data, error } = await authClient.auth.signInWithPassword({
    email, password: String(req.body.password || '')
  })
  if (error || !data.user) {
    const invalidCredentials = error?.code === 'invalid_credentials' ||
      error?.code === 'email_not_confirmed' || error?.status === 400
    if (error && !invalidCredentials) {
      log('error', 'organizer.login.auth_failed', {
        requestId: req.requestId,
        ...errorDetails(error)
      })
      return fail(res, 500, 'Não foi possível concluir. Tente novamente.')
    }
    if (await recordBadLogin(keys)) return fail(res, 429, 'Muitas tentativas. Tente novamente em 10 minutos.')
    logRequest(req, 'organizer.login.rejected')
    return fail(res, 401, 'E-mail ou senha incorretos.')
  }
  const organizer = await result(supabase.from('organizers').select('id,name,email,role,active')
    .eq('user_id', data.user.id).maybeSingle())
  if (!organizer || !organizer.active) {
    await authClient.auth.signOut()
    return fail(res, 401, 'E-mail ou senha incorretos.')
  }
  await clearBadLogin(keys)
  await writeSession(res, null, organizer.id)
  logRequest(req, 'organizer.login.completed', { role: organizer.role })
  res.json({ user: { id: organizer.id, name: organizer.name, email: organizer.email, role: organizer.role, kind: 'organizer' } })
}))

app.post('/api/invitations/accept', wrap(async (req, res) => {
  logRequest(req, 'invitation.accept.started')
  const inviteToken = String(req.body.token || '')
  const email = String(req.body.email || '').trim().toLowerCase()
  const name = String(req.body.name || '').trim()
  const password = String(req.body.password || '')
  if (!inviteToken || name.length < 2 || name.length > 100 || password.length < 12 ||
      password.length > 200 || password !== req.body.confirmPassword) {
    return fail(res, 400, 'Informe seu nome e uma senha de pelo menos 12 caracteres. As senhas precisam ser iguais.')
  }
  const tokenHash = hash(inviteToken)
  const invitation = await result(supabase.from('invitations').select('*')
    .eq('token_hash', tokenHash).is('used_at', null).is('cancelled_at', null).gt('expires_at', now()).maybeSingle())
  if (!invitation || invitation.email.toLowerCase() !== email) return fail(res, 400, 'Este convite não é válido ou já expirou. Peça um novo ao owner.')

  const authAdmin = supabase.auth.admin
  const { data: created, error: createError } = await authAdmin.createUser({
    email, password, email_confirm: true, user_metadata: { name }
  })
  let authUser = created?.user
  let createdAuthUser = !createError && Boolean(authUser)

  if (createError || !authUser) {
    const status = createError?.status
    const code = createError?.code
    const alreadyExists = code === 'user_already_exists' || code === 'email_exists' ||
      /already (?:been )?(?:registered|used)|user already exists/i.test(createError?.message || '')

    if (alreadyExists) {
      logRequest(req, 'invitation.auth_user.already_exists')
      let existingAuthUser = null
      for (let page = 1; !existingAuthUser; page += 1) {
        const { data, error: listError } = await authAdmin.listUsers({ page, perPage: 1000 })
        if (listError) {
          log('error', 'invitation.auth_user.lookup_failed', {
            requestId: req.requestId,
            status: listError.status,
            code: listError.code
          })
          return fail(res, 502, 'Não foi possível localizar a conta existente no Supabase Auth. Peça ao owner para verificar o terminal da API.')
        }
        existingAuthUser = data.users.find((user) => user.email?.toLowerCase() === email) || null
        if (data.users.length < 1000) break
      }

      if (!existingAuthUser) {
        logRequest(req, 'invitation.auth_user.lookup_empty', {}, 'warn')
        return fail(res, 502, 'O Supabase Auth sinalizou uma conta existente, mas não foi possível localizá-la. Peça ao owner para verificar o terminal da API.')
      }

      const [linkedByUser, linkedByEmail] = await Promise.all([
        result(supabase.from('organizers').select('id').eq('user_id', existingAuthUser.id).maybeSingle()),
        result(supabase.from('organizers').select('id').ilike('email', email).maybeSingle())
      ])
      if (linkedByUser || linkedByEmail) {
        return fail(res, 409, 'Esta conta já está vinculada a um organizador. Peça ao owner para verificar o acesso antes de continuar.')
      }

      const { data: updated, error: updateError } = await authAdmin.updateUserById(existingAuthUser.id, {
        password, email_confirm: true, user_metadata: { name }
      })
      if (updateError || !updated.user) {
        log('error', 'invitation.auth_user.password_update_failed', {
          requestId: req.requestId,
          status: updateError?.status,
          code: updateError?.code
        })
        if (updateError?.code === 'weak_password') {
          return fail(res, 400, 'A senha não atende aos requisitos de segurança do Supabase. Tente uma senha diferente, com pelo menos 12 caracteres.')
        }
        return fail(res, 502, 'O Supabase Auth não conseguiu definir a senha deste convite. Peça ao owner para verificar o terminal da API.')
      }

      authUser = updated.user
      createdAuthUser = false
      logRequest(req, 'invitation.auth_user.password_set')
    } else {
      log('error', 'invitation.auth_user.create_failed', { requestId: req.requestId, status, code })
      if (code === 'weak_password' || /password.*(weak|length|characters|requirements)/i.test(createError?.message || '')) {
        return fail(res, 400, 'A senha não atende aos requisitos de segurança do Supabase. Tente uma senha diferente, com pelo menos 12 caracteres.')
      }
      if (status === 401 || status === 403) {
        return fail(res, 500, 'O servidor não conseguiu autenticar no Supabase Auth. Peça ao owner para verificar a SUPABASE_SECRET_KEY no .env.')
      }
      if (status === 429) return fail(res, 429, 'O Supabase limitou tentativas de criação. Aguarde alguns minutos e tente novamente.')
      return fail(res, 502, 'O Supabase Auth não conseguiu criar o acesso. Peça ao owner para conferir o terminal da API usando o código e status registrados.')
    }
  }

  if (createdAuthUser) logRequest(req, 'invitation.auth_user.created')
  let organizer
  try {
    organizer = await rpc('accept_organizer_invitation', {
      p_token: inviteToken, p_name: name, p_user_id: authUser.id, p_email: email
    })
  } catch (error) {
    if (createdAuthUser) {
      const { error: deleteError } = await authAdmin.deleteUser(authUser.id)
      if (deleteError) {
        log('error', 'invitation.auth_user.cleanup_failed', {
          requestId: req.requestId,
          status: deleteError.status,
          code: deleteError.code
        })
      }
    }
    if (error.code === 'P0002' || error.code === '23505') {
      return fail(res, 400, 'Este convite não é válido ou já expirou. Peça um novo ao owner.')
    }
    throw error
  }
  await writeSession(res, null, organizer.id)
  logRequest(req, 'invitation.accept.completed', { role: organizer.role })
  res.status(201).json({ ok: true })
}))

app.get('/api/invitations/:token', wrap(async (req, res) => {
  const invitation = await result(supabase.from('invitations').select('email')
    .eq('token_hash', hash(req.params.token)).is('used_at', null)
    .is('cancelled_at', null).gt('expires_at', now()).maybeSingle())
  if (!invitation) return fail(res, 404, 'Este convite não é válido ou já expirou.')
  res.json({ email: invitation.email })
}))

async function registrationsByOccurrence(occurrenceIds) {
  if (!occurrenceIds.length) return []
  return result(supabase.from('registrations').select('id,occurrence_id,person_id,situation,payment,wait_position,notice_seen')
    .in('occurrence_id', occurrenceIds))
}

async function reservationsByOccurrence(occurrenceIds) {
  if (!occurrenceIds.length) return []
  return result(supabase.from('payment_reservations')
    .select('id,occurrence_id,person_id,registration_id,expires_at')
    .eq('status', 'active').gt('expires_at', now()).in('occurrence_id', occurrenceIds))
}

async function proofsByRegistration(registrationIds) {
  if (!registrationIds.length) return []
  const proofs = await result(supabase.from('payment_proofs')
    .select('id,registration_id,storage_path,file_name,content_type,file_size,sha256,comment,status,refusal_reason,resubmit_until,duplicate_hash,submitted_at')
    .in('registration_id', registrationIds))
  if (!proofs.length) return []
  const attachments = await result(supabase.from('payment_proof_attachments')
    .select('payment_proof_id,id,file_name,content_type,file_size,sha256,duplicate_hash,storage_path')
    .in('payment_proof_id', proofs.map(proof => proof.id)))
  const attachmentsByProof = new Map()
  for (const attachment of attachments) {
    const list = attachmentsByProof.get(attachment.payment_proof_id) || []
    list.push(attachment)
    attachmentsByProof.set(attachment.payment_proof_id, list)
  }
  return proofs.map(proof => ({
    ...proof,
    attachments: attachmentsByProof.get(proof.id) || [],
    file_count: 1 + (attachmentsByProof.get(proof.id) || []).length
  }))
}

async function proofStatusesByRegistration(registrationIds) {
  if (!registrationIds.length) return []
  return result(supabase.from('payment_proofs').select('registration_id,status')
    .in('registration_id', registrationIds))
}

async function uploadRecord(uploadId, personId) {
  return result(supabase.from('payment_uploads').select('*')
    .eq('id', uploadId).eq('person_id', personId).maybeSingle())
}

async function reportPages(queryForPage) {
  const rows = []
  for (let offset = 0; ; offset += 1000) {
    const page = await result(queryForPage().range(offset, offset + 999))
    rows.push(...page)
    if (page.length < 1000) return rows
  }
}

async function eventCreator(eventId) {
  const creation = await result(supabase.from('audit').select('actor_id')
    .eq('action', 'create_event').eq('target_kind', 'event').eq('target_id', eventId)
    .order('created_at', { ascending: true }).limit(1).maybeSingle())
  if (!creation?.actor_id) return null
  return result(supabase.from('organizers').select('id,name').eq('id', creation.actor_id).maybeSingle())
}

async function occurrenceDetailQuery(req, queryName, query) {
  try {
    return await query
  } catch (error) {
    log('error', 'occurrence.detail.query_failed', {
      requestId: req.requestId,
      query: queryName,
      ...errorDetails(error)
    })
    throw error
  }
}

app.get('/api/events', auth, wrap(async (req, res) => {
 let query = supabase.from('occurrences')
   .select('*,events!inner(name,modality_id,type,active,modalities!inner(id,name,slug,archived_at))')
    .eq('events.active', true).eq('open', true)
    .gte('starts_at', new Date(Date.now() - 86400000).toISOString())
    .order('starts_at')
  const occurrences = await result(query)
  const registrations = await registrationsByOccurrence(occurrences.map((occurrence) => occurrence.id))
  const [reservations, proofs] = await Promise.all([
    reservationsByOccurrence(occurrences.map((occurrence) => occurrence.id)),
    proofStatusesByRegistration(registrations.map((registration) => registration.id))
  ])
  const events = occurrences.map((occurrence) => {
    const { events: event, ...row } = occurrence
    return withCounts({
      ...row, name: event.name, modality_id: event.modality_id,
      modality: event.modalities.name, modality_archived_at: event.modalities.archived_at,
      type: event.type, image_url: eventImageUrl(row.image_path)
    }, registrations, req.user.kind === 'person' ? req.user.id : null, reservations, proofs)
  })
  res.json({ events })
}))

app.get('/api/payment-config', auth, wrap(async (_req, res) => {
  res.json(await paymentDefaults())
}))

app.get('/api/modalities', auth, wrap(async (_req, res) => {
  const modalities = await result(supabase.from('modalities')
    .select('id,name,slug,archived_at').is('archived_at', null).order('name'))
  res.json({ modalities })
}))

app.get('/api/admin/modalities', auth, requireOrganizer, wrap(async (_req, res) => {
  const rows = await result(supabase.from('modalities')
    .select('id,name,slug,archived_at,created_at,events(count)').order('name'))
  res.json({ modalities: rows.map(({ events, ...modality }) => ({
    ...modality, event_count: events?.[0]?.count ?? 0
  })) })
}))

app.get('/api/admin/modalities/:id/report.xlsx', auth, requireOrganizer, wrap(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return fail(res, 422, 'Modalidade inválida.')
  }
  const modality = await result(supabase.from('modalities')
    .select('id,name').eq('id', req.params.id).maybeSingle())
  if (!modality) return fail(res, 404, 'Modalidade não encontrada.')

  const todayStart = dateAtLocalTime(localDate(), '00:00').toISOString()
  const generatedAt = new Date()
  const occurrences = await reportPages(() => supabase.from('occurrences')
    .select('id,starts_at,ends_at,seats,price_cents,event:events!inner(name,modality_id,active)')
    .eq('event.modality_id', modality.id)
    .eq('event.active', true)
    .eq('open', true)
    .gte('starts_at', todayStart)
    .gt('ends_at', generatedAt.toISOString())
    .order('starts_at', { ascending: true })
    .order('id', { ascending: true }))
  if (!occurrences.length) return fail(res, 404, 'Não há eventos elegíveis para exportar.', 'REPORT_NO_OCCURRENCES')

  const occurrenceIds = occurrences.map(occurrence => occurrence.id)
  const registrations = []
  for (let offset = 0; offset < occurrenceIds.length; offset += 100) {
    const occurrenceBatch = occurrenceIds.slice(offset, offset + 100)
    registrations.push(...await reportPages(() => supabase.from('registrations')
      .select('occurrence_id,situation,payment,wait_position,created_at,paid_at,person:people!inner(name,phone)')
      .in('occurrence_id', occurrenceBatch)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })))
  }
  const registrationsById = new Map(occurrenceIds.map(id => [id, []]))
  for (const registration of registrations) {
    registrationsById.get(registration.occurrence_id).push(registration)
  }
  const reportOccurrences = occurrences.map(({ event, ...occurrence }) => ({
    ...occurrence,
    event,
    registrations: registrationsById.get(occurrence.id)
  }))
  const registrationCount = registrations.length
  const largeReport = registrationCount >= REPORT_WARNING_THRESHOLD
  if (largeReport) {
    logRequest(req, 'modality.report.large', {
      occurrenceCount: occurrences.length,
      registrationCount
    }, 'warn')
  }
  const { generateModalityReport } = await import('./modality-report.js')
  const workbook = await generateModalityReport({
    modality,
    occurrences: reportOccurrences,
    generatedAt
  })
  await recordAudit('organizer', req.user.id, 'export_modality_report', 'modality', modality.id, {
    name: modality.name,
    occurrence_count: String(occurrences.length),
    registration_count: String(registrationCount)
  })

  const slug = modality.name.normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'modalidade'
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="ethos-${slug}-${localDate()}.xlsx"`)
  res.setHeader('Cache-Control', 'private, no-store')
  if (largeReport) res.setHeader('X-Report-Warning', 'large')
  res.send(workbook)
}))

app.get('/api/admin/occurrences/:id/report.xlsx', auth, requireOrganizer, wrap(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return fail(res, 422, 'Evento inválido.')
  }
  const generatedAt = new Date()
  const occurrenceRow = await result(supabase.from('occurrences')
    .select('id,starts_at,ends_at,seats,price_cents,events!inner(id,name,modality_id,active,modalities!inner(id,name))')
    .eq('id', req.params.id)
    .eq('events.active', true)
    .eq('open', true)
    .gte('starts_at', dateAtLocalTime(localDate(), '00:00').toISOString())
    .gt('ends_at', generatedAt.toISOString())
    .maybeSingle())
  if (!occurrenceRow) return fail(res, 404, 'Este evento não está elegível para exportação.', 'REPORT_NO_OCCURRENCES')

  const { events: event, ...occurrence } = occurrenceRow
  const registrations = await reportPages(() => supabase.from('registrations')
    .select('occurrence_id,situation,payment,wait_position,created_at,paid_at,person:people!inner(name,phone)')
    .eq('occurrence_id', occurrence.id)
    .order('created_at', { ascending: true })
    .order('id', { ascending: true }))
  const modality = { id: event.modalities.id, name: event.modalities.name }
  const occurrenceCount = registrations.length
  const largeReport = occurrenceCount >= REPORT_WARNING_THRESHOLD
  if (largeReport) {
    logRequest(req, 'occurrence.report.large', {
      occurrenceCount: 1,
      registrationCount: occurrenceCount
    }, 'warn')
  }
  const { generateModalityReport } = await import('./modality-report.js')
  const workbook = await generateModalityReport({
    modality,
    occurrences: [{ ...occurrence, event, registrations }],
    generatedAt
  })
  await recordAudit('organizer', req.user.id, 'export_occurrence_report', 'occurrence', occurrence.id, {
    name: event.name,
    modality: modality.name,
    registration_count: String(occurrenceCount)
  })

  const slug = event.name.normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'evento'
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', `attachment; filename="ethos-${slug}-${localDate()}.xlsx"`)
  res.setHeader('Cache-Control', 'private, no-store')
  if (largeReport) res.setHeader('X-Report-Warning', 'large')
  res.send(workbook)
}))

app.get('/api/admin/modalities/preview', auth, requireOrganizer, wrap(async (req, res) => {
  if (!isValidModalityName(req.query.name)) {
    return fail(res, 400, 'Use de 2 a 80 letras, números, espaços ou hífens.')
  }
  const normalized = normalizeModality(req.query.name)
  if (!normalized || normalized.name.length < 2 || normalized.name.length > 80) {
    return fail(res, 400, 'Informe uma modalidade válida com 2 a 80 caracteres.')
  }
  const modalities = await result(supabase.from('modalities')
    .select('id,name,slug,archived_at,events(count)').order('name'))
  const exact = modalities.find(modality => modality.slug === normalized.slug) || null
  const similar = modalities.filter(modality => modality.slug !== normalized.slug &&
    modalityDistance(modality.slug, normalized.slug) <= Math.max(2, Math.floor(normalized.slug.length * 0.2)))
    .map(({ events, ...modality }) => ({ ...modality, event_count: events?.[0]?.count ?? 0 }))
  const exactResult = exact
    ? (({ events, ...modality }) => ({ ...modality, event_count: events?.[0]?.count ?? 0 }))(exact)
    : null
  res.json({ normalized, exact: exactResult, similar })
}))

app.post('/api/admin/modalities', auth, requireOrganizer, wrap(async (req, res) => {
  if (!isValidModalityName(req.body.name)) {
    return fail(res, 400, 'Use de 2 a 80 letras, números, espaços ou hífens.')
  }
  const normalized = normalizeModality(req.body.name)
  if (!normalized || normalized.name.length < 2 || normalized.name.length > 80) {
    return fail(res, 400, 'Informe uma modalidade válida com 2 a 80 caracteres.')
  }

  const existing = await result(supabase.from('modalities').select('id,name,slug,archived_at')
    .eq('slug', normalized.slug).maybeSingle())
  if (existing) return res.json({ modality: existing, created: false })

  try {
    const modality = await result(supabase.from('modalities').insert(normalized)
      .select('id,name,slug,archived_at,created_at').single())
    await recordAudit('organizer', req.user.id, 'create_modality', 'modality', modality.id, {
      name: modality.name, slug: modality.slug
    })
    return res.status(201).json({ modality, created: true })
  } catch (error) {
    if (error.code !== '23505') throw error
    const modality = await result(supabase.from('modalities').select('id,name,slug,archived_at')
      .eq('slug', normalized.slug).single())
    res.json({ modality, created: false })
  }
}))

app.patch('/api/admin/modalities/:id', auth, requireOrganizer, wrap(async (req, res) => {
  if (!isValidModalityName(req.body.name)) {
    return fail(res, 400, 'Use de 2 a 80 letras, números, espaços ou hífens.')
  }
  const normalized = normalizeModality(req.body.name)
  if (!normalized || normalized.name.length < 2 || normalized.name.length > 80) {
    return fail(res, 400, 'Informe um nome válido com 2 a 80 caracteres.')
  }
  let modality
  try {
    modality = await result(supabase.from('modalities')
      .update(normalized).eq('id', req.params.id)
      .select('id,name,slug,archived_at,created_at').maybeSingle())
  } catch (error) {
    if (error.code === '23505') return fail(res, 409, 'Já existe outra modalidade com esse nome normalizado.')
    throw error
  }
  if (!modality) return fail(res, 404, 'Modalidade não encontrada.')
  await recordAudit('organizer', req.user.id, 'rename_modality', 'modality', modality.id, {
    name: modality.name, slug: modality.slug
  })
  res.json({ modality })
}))

app.patch('/api/admin/modalities/:id/status', auth, requireOrganizer, wrap(async (req, res) => {
  if (typeof req.body.archived !== 'boolean') return fail(res, 400, 'Informe se a modalidade deve ser arquivada.')
  const { data: modality, error } = await supabase.from('modalities')
    .update({ archived_at: req.body.archived ? now() : null }).eq('id', req.params.id)
    .select('id,name,slug,archived_at,created_at').maybeSingle()
  if (error) {
    const failure = new Error(error.message)
    failure.code = error.code
    throw failure
  }
  if (!modality) return fail(res, 404, 'Modalidade não encontrada.')
  await recordAudit('organizer', req.user.id, req.body.archived ? 'archive_modality' : 'reactivate_modality',
    'modality', modality.id, { name: modality.name })
  res.json({ modality })
}))

app.post('/api/admin/modalities/:id/merge', auth, requireOwner, wrap(async (req, res) => {
  const targetId = String(req.body.target_id || '')
  if (!targetId || targetId === req.params.id) return fail(res, 400, 'Escolha outra modalidade como destino.')
  const targetModality = await result(supabase.from('modalities')
    .select('id,name,archived_at').eq('id', targetId).maybeSingle())
  if (!targetModality) return fail(res, 404, 'Modalidade de destino não encontrada.')
  if (targetModality.archived_at) return fail(res, 409, 'Reative a modalidade de destino antes de mesclar.')
  const affected = await rpc('merge_modalities', {
    p_source_id: req.params.id, p_target_id: targetId
  })
  const modalities = await result(supabase.from('modalities')
    .select('id,name,slug,archived_at').in('id', [req.params.id, targetId]))
  const source = modalities.find(modality => modality.id === req.params.id)
  const target = modalities.find(modality => modality.id === targetId)
  await recordAudit('organizer', req.user.id, 'merge_modalities', 'modality', req.params.id, {
    source: source?.name || req.params.id, target: target?.name || targetId, event_count: String(affected)
  })
  res.json({ affected, target })
}))

app.delete('/api/admin/modalities/:id', auth, requireOwner, wrap(async (req, res) => {
  const modality = await result(supabase.from('modalities').select('name').eq('id', req.params.id).maybeSingle())
  if (!modality) return fail(res, 404, 'Modalidade não encontrada.')
  await rpc('delete_unused_modality', { p_modality_id: req.params.id })
  await recordAudit('organizer', req.user.id, 'delete_modality', 'modality', req.params.id, { name: modality.name })
  res.json({ ok: true })
}))

app.get('/api/my-registrations', auth, requirePerson, wrap(async (req, res) => {
  const registrations = await result(supabase.from('registrations').select('*').eq('person_id', req.user.id))
  if (!registrations.length) return res.json({ registrations: [] })
  const occurrenceIds = registrations.map((registration) => registration.occurrence_id)
  const occurrences = await result(supabase.from('occurrences').select('*,events!inner(name,modality_id,type,modalities!inner(id,name,slug,archived_at))')
    .in('id', occurrenceIds).order('starts_at'))
  const [counts, reservations, proofs] = await Promise.all([
    registrationsByOccurrence(occurrenceIds),
    reservationsByOccurrence(occurrenceIds),
    proofsByRegistration(registrations.map((registration) => registration.id))
  ])
  const proofsById = new Map(proofs.map((proof) => [proof.registration_id, proof]))
  res.json({ registrations: occurrences.map((occurrence) => {
    const { events: event, ...row } = occurrence
    const own = registrations.find((registration) => registration.occurrence_id === row.id)
    const proof = proofsById.get(own?.id)
    return { ...withCounts({
      ...row, name: event.name, modality_id: event.modality_id,
      modality: event.modalities.name, modality_archived_at: event.modalities.archived_at,
      type: event.type, image_url: eventImageUrl(row.image_path)
    }, counts, req.user.id, reservations, proofs), ...own, occurrence_id: row.id,
    payment_proof_status: proof?.status,
    payment_proof_comment: proof?.comment,
    payment_proof_refusal_reason: proof?.status === 'rejected' ? proof.refusal_reason : undefined,
    payment_proof_resubmit_until: proof?.status === 'rejected' ? proof.resubmit_until : undefined
    }
  }) })
}))

app.get('/api/occurrences/:id', auth, wrap(async (req, res) => {
  const occurrence = await occurrenceDetailQuery(req, 'occurrence_with_event_and_modality',
    result(supabase.from('occurrences').select('*,events!inner(id,name,modality_id,type,active,modalities!inner(id,name,slug,archived_at))')
      .eq('id', req.params.id).maybeSingle()))
  if (!occurrence) return fail(res, 404, 'Este evento não foi encontrado.')
  const { events: event, ...row } = occurrence
  await rpc('advance_occurrence_waitlist', { p_occurrence_id: occurrence.id })
  const registrations = await occurrenceDetailQuery(req, 'registrations_for_occurrence',
    result(supabase.from('registrations').select('*')
      .eq('occurrence_id', occurrence.id).order('wait_position', { ascending: true, nullsFirst: true })
      .order('created_at')))
  const [reservations, proofs] = await Promise.all([
    occurrenceDetailQuery(req, 'payment_reservations_for_occurrence', reservationsByOccurrence([occurrence.id])),
    occurrenceDetailQuery(req, 'payment_proofs_for_occurrence',
      proofsByRegistration(registrations.map((registration) => registration.id)))
  ])
  const proofsById = new Map(proofs.map((proof) => [proof.registration_id, proof]))
  const organizer = req.user.kind === 'organizer'
  const personIds = [...new Set([
    ...registrations.map((registration) => registration.person_id),
    ...(organizer ? reservations.map((reservation) => reservation.person_id) : [])
  ])]
  const people = personIds.length
    ? await occurrenceDetailQuery(req, 'people_for_registrations',
      result(supabase.from('people').select('id,name,phone').in('id', personIds)))
    : []
  const peopleById = new Map(people.map((person) => [person.id, person]))
  const reservationRows = organizer ? reservations.map(reservation => ({
    id: reservation.id,
    person_id: reservation.person_id,
    name: peopleById.get(reservation.person_id)?.name || 'Pessoa removida',
    expires_at: reservation.expires_at,
    registration_id: reservation.registration_id
  })) : []
  const ownReservation = !organizer
    ? reservations.find(reservation => reservation.person_id === req.user.id)
    : null
  const rows = registrations.map((registration) => {
    const person = peopleById.get(registration.person_id)
    const proof = proofsById.get(registration.id)
    return {
      id: registration.id, situation: registration.situation, payment: registration.payment,
      wait_position: registration.wait_position, created_at: registration.created_at,
      waitlist_offered_at: organizer || registration.person_id === req.user.id
        ? registration.waitlist_offered_at : undefined,
      waitlist_snoozed_at: organizer || registration.person_id === req.user.id
        ? registration.waitlist_snoozed_at : undefined,
      promoted_at: registration.promoted_at, notice_seen: registration.notice_seen,
      name: person?.name || 'Pessoa removida', person_id: registration.person_id,
      ...(organizer ? {
        phone: person?.phone,
        payment_proof_status: proof?.status,
        payment_proof_comment: proof?.comment,
        payment_proof_duplicate_hash: proof?.duplicate_hash,
        payment_proof_file_name: proof?.file_name,
        payment_proof_content_type: proof?.content_type,
        payment_proof_file_count: proof?.file_count
      } : registration.person_id === req.user.id ? {
        payment_proof_status: proof?.status,
        payment_proof_comment: proof?.comment,
        payment_proof_refusal_reason: proof?.status === 'rejected' ? proof.refusal_reason : undefined,
        payment_proof_resubmit_until: proof?.status === 'rejected' ? proof.resubmit_until : undefined
      } : {})
    }
  }).sort((left, right) => left.situation === right.situation
    ? (left.situation === 'confirmed' ? left.created_at.localeCompare(right.created_at) : left.wait_position - right.wait_position)
    : left.situation === 'confirmed' ? -1 : 1)
  const [ownerName, ownerWhatsapp, creator] = await Promise.all([
    occurrenceDetailQuery(req, 'owner_name_setting', setting('owner_name')),
    occurrenceDetailQuery(req, 'owner_whatsapp_setting', setting('owner_whatsapp')),
    organizer
      ? occurrenceDetailQuery(req, 'event_creator', eventCreator(event.id))
      : Promise.resolve(null)
  ])
  const counted = withCounts(row, registrations, req.user.kind === 'person' ? req.user.id : null, reservations, proofs)
  res.json({
    occurrence: {
      ...counted, name: event.name, modality_id: event.modality_id,
      modality: event.modalities.name, modality_archived_at: event.modalities.archived_at,
      type: event.type, series_active: event.active, image_url: eventImageUrl(row.image_path),
      ...(creator ? { created_by_name: creator.name } : {})
    },
    registrations: rows,
    reservations: reservationRows,
    my_reservation: ownReservation
      ? {
          id: ownReservation.id,
          expires_at: ownReservation.expires_at,
          registration_id: ownReservation.registration_id
        }
      : null,
    closedForJoin: new Date(row.starts_at).getTime() - Date.now() <= row.cutoff_hours * 3600000,
    ownerName, ownerWhatsapp
  })
}))

async function createPaymentUpload(req, res, {
  occurrenceId, reservationId = null, registrationId = null, forceNew = false
}) {
  const storageApiKey = process.env.SUPABASE_ANON_KEY?.trim()
  if (!storageApiKey) {
    fail(res, 503, 'O envio de comprovantes está indisponível. Peça ao organizador para configurar o Supabase no servidor.')
    return null
  }
  const storagePath = `${randomUUID()}/${randomUUID()}`
  let upload
  try {
    ;[upload] = await rpc('create_payment_upload', {
      p_occurrence_id: occurrenceId,
      p_person_id: req.user.id,
      p_storage_path: storagePath,
      p_reservation_id: reservationId,
      p_registration_id: registrationId,
      p_force_new: forceNew
    })
  } catch (error) {
    if (error?.message?.startsWith('Limite de envio atingido.')) {
      fail(res, 429, error.message)
      return null
    }
    throw error
  }
  return signedPaymentUpload(upload, storageApiKey)
}

async function signedPaymentUpload(upload, storageApiKey) {
  const signed = await supabase.storage.from(PAYMENT_PROOF_BUCKET)
    .createSignedUploadUrl(upload.storage_path, { upsert: true })
  if (signed.error) throw new Error(signed.error.message)
  const uploadUrl = new URL(
    signed.data.signedUrl.replace(/^\//, ''),
    `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/`
  ).toString()
  return {
    uploadId: upload.upload_id || upload.id,
    uploadUrl,
    token: signed.data.token,
    storageApiKey,
    expiresAt: upload.expires_at
  }
}

function eventImageUrl(storagePath) {
  if (!storagePath) return undefined
  return supabase.storage.from(EVENT_IMAGE_BUCKET).getPublicUrl(storagePath).data.publicUrl
}

function isStagedEventImagePath(storagePath, organizerId) {
  return typeof storagePath === 'string'
    && new RegExp(`^staged/${organizerId}/[0-9a-f-]{36}$`, 'i').test(storagePath)
}

async function resolveEventImagePath(value, organizerId, existingPaths = []) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') return null
  const storagePath = value.trim()
  if (!storagePath) return ''
  if (existingPaths.includes(storagePath)) return storagePath
  if (!isStagedEventImagePath(storagePath, organizerId)) return null

  const { data, error } = await supabase.storage.from(EVENT_IMAGE_BUCKET).download(storagePath)
  if (error) throw new Error(`Não foi possível validar a foto do evento: ${error.message}`)
  const buffer = Buffer.from(await data.arrayBuffer())
  try {
    inspectEventImage(buffer, data.type)
  } catch (failure) {
    if (failure instanceof RangeError || failure instanceof TypeError) return null
    throw failure
  }
  return storagePath
}

async function cleanupUnusedEventImage(storagePath) {
  if (!storagePath) return false
  const [eventReferences, occurrenceReferences] = await Promise.all([
    result(supabase.from('events').select('id').eq('image_path', storagePath).limit(1)),
    result(supabase.from('occurrences').select('id').eq('image_path', storagePath).limit(1))
  ])
  if (eventReferences.length || occurrenceReferences.length) return false
  const { error } = await supabase.storage.from(EVENT_IMAGE_BUCKET).remove([storagePath])
  if (error) throw new Error(`Não foi possível limpar a foto não utilizada: ${error.message}`)
  return true
}

async function enqueuePaymentStorageCleanup(storagePath) {
  await result(supabase.from('payment_storage_cleanup_queue')
    .upsert({ storage_path: storagePath }, { onConflict: 'storage_path', ignoreDuplicates: true }))
}

app.post('/api/occurrences/:id/payment-reservation', auth, requirePerson, wrap(async (req, res) => {
  const occurrence = await result(supabase.from('occurrences')
    .select('id,price_cents,pix_key').eq('id', req.params.id).maybeSingle())
  if (!occurrence) return fail(res, 404, 'Evento não encontrado.')
  if (occurrence.price_cents <= 0) return fail(res, 409, 'Este evento não exige pagamento antecipado.')
  const defaults = await paymentDefaults()
  const pixKey = occurrence.pix_key || await setting('default_pix')
  if (!pixKey || !defaults.recipientName || !defaults.recipientCity) {
    return fail(res, 409, 'O pagamento ainda não está configurado. Fale com o organizador.')
  }
  let reservation
  try {
    [reservation] = await rpc('reserve_paid_occurrence', {
      p_occurrence_id: occurrence.id, p_person_id: req.user.id
    })
  } catch (error) {
    if (error?.message === 'EVENT_FULL') {
      return fail(res, 409, 'Evento lotado. Você pode entrar na lista de espera sem pagar.', 'EVENT_FULL')
    }
    if (error?.message?.startsWith('Limite de envio atingido.')) {
      return fail(res, 429, error.message)
    }
    if (error?.message === 'WAITLIST_PRIORITY') {
      return fail(res, 409, 'A lista de espera tem prioridade. Entre nela para aguardar sua vez.', 'WAITLIST_PRIORITY')
    }
    if (error?.message === 'WAITLIST_NOT_ELIGIBLE') {
      return fail(res, 409, 'Esta vaga ainda não foi liberada para sua conta.', 'WAITLIST_NOT_ELIGIBLE')
    }
    throw error
  }
  const upload = await createPaymentUpload(req, res, {
    occurrenceId: occurrence.id, reservationId: reservation.reservation_id
  })
  if (!upload) return
  res.status(201).json({
    reservationId: reservation.reservation_id,
    expiresAt: reservation.expires_at,
    pixKey,
    upload
  })
}))

app.post('/api/registrations/:id/proof-upload', auth, requirePerson, wrap(async (req, res) => {
  const registration = await result(supabase.from('registrations')
    .select('id,occurrence_id').eq('id', req.params.id).eq('person_id', req.user.id).maybeSingle())
  if (!registration) return fail(res, 404, 'Inscrição não encontrada.')
  const [occurrence, defaults] = await Promise.all([
    result(supabase.from('occurrences').select('pix_key').eq('id', registration.occurrence_id).maybeSingle()),
    paymentDefaults()
  ])
  const pixKey = occurrence?.pix_key || await setting('default_pix')
  if (!pixKey || !defaults.recipientName || !defaults.recipientCity) {
    return fail(res, 409, 'O pagamento ainda não está configurado. Fale com o organizador.')
  }
  const reservation = await result(supabase.from('payment_reservations')
    .select('id').eq('occurrence_id', registration.occurrence_id).eq('person_id', req.user.id)
    .eq('status', 'active').gt('expires_at', now()).maybeSingle())
  const upload = await createPaymentUpload(req, res, {
    occurrenceId: registration.occurrence_id,
    ...(reservation ? { reservationId: reservation.id } : { registrationId: registration.id })
  })
  if (!upload) return
  res.status(201).json({ ...upload, pixKey })
}))

app.post('/api/payment-uploads/:id/additional', auth, requirePerson, wrap(async (req, res) => {
  const count = req.body.count
  if (!Number.isInteger(count) || count < 1 || count > MAX_PAYMENT_PROOF_FILES - 1) {
    return fail(res, 422, 'É possível adicionar de 1 a 2 comprovantes.')
  }
  const baseUpload = await uploadRecord(req.params.id, req.user.id)
  if (!baseUpload || baseUpload.status !== 'created' || new Date(baseUpload.expires_at).getTime() <= Date.now()) {
    return fail(res, 409, 'O envio expirou. Inicie novamente.')
  }
  const storageApiKey = process.env.SUPABASE_ANON_KEY?.trim()
  if (!storageApiKey) {
    return fail(res, 503, 'O envio de comprovantes está indisponível. Peça ao organizador para configurar o Supabase no servidor.')
  }
  let existingQuery = supabase.from('payment_uploads').select('*')
    .eq('person_id', req.user.id).eq('occurrence_id', baseUpload.occurrence_id)
    .eq('status', 'created').gt('expires_at', now()).order('created_at')
  existingQuery = baseUpload.reservation_id
    ? existingQuery.eq('reservation_id', baseUpload.reservation_id)
    : existingQuery.eq('registration_id', baseUpload.registration_id)
  const existing = (await result(existingQuery)).filter(upload => upload.id !== baseUpload.id).slice(0, count)
  const uploads = await Promise.all(existing.map(upload => signedPaymentUpload(upload, storageApiKey)))
  try {
    for (let index = existing.length; index < count; index++) {
      const upload = await createPaymentUpload(req, res, {
        occurrenceId: baseUpload.occurrence_id,
        reservationId: baseUpload.reservation_id,
        registrationId: baseUpload.registration_id,
        forceNew: true
      })
      if (!upload) {
        if (uploads.length) {
          await result(supabase.from('payment_uploads').update({ status: 'expired' })
            .in('id', uploads.map(created => created.uploadId)))
        }
        return
      }
      uploads.push(upload)
    }
  } catch (error) {
    if (uploads.length) {
      await result(supabase.from('payment_uploads').update({ status: 'expired' })
        .in('id', uploads.map(created => created.uploadId)))
    }
    throw error
  }
  res.status(201).json({ uploads })
}))

app.post('/api/payment-uploads/:id/complete', auth, requirePerson, wrap(async (req, res) => {
  const anchor = await uploadRecord(req.params.id, req.user.id)
  if (!anchor) {
    return fail(res, 409, 'O envio expirou. Inicie novamente.')
  }
  const requestedFiles = Array.isArray(req.body.files) ? req.body.files : [{
    uploadId: req.params.id, fileName: req.body.fileName, contentType: req.body.contentType
  }]
  if (!requestedFiles.length || requestedFiles.length > MAX_PAYMENT_PROOF_FILES
    || requestedFiles.some(file => !file || typeof file.uploadId !== 'string'
      || typeof file.fileName !== 'string' || typeof file.contentType !== 'string')
    || new Set(requestedFiles.map(file => file.uploadId)).size !== requestedFiles.length) {
    return fail(res, 422, 'Envie de 1 a 3 comprovantes diferentes.')
  }
  const comment = String(req.body.comment || '')
  if (comment.length > 500) return fail(res, 422, 'O comentário deve ter até 500 caracteres.')
  const uploadIds = requestedFiles.map(file => file.uploadId)
  const uploads = await result(supabase.from('payment_uploads').select('*')
    .eq('person_id', req.user.id).in('id', uploadIds))
  if (uploads.length !== requestedFiles.length) return fail(res, 403, 'Um ou mais envios não pertencem à sua conta.')
  const uploadsById = new Map(uploads.map(upload => [upload.id, upload]))
  if (uploads.some(item => item.occurrence_id !== anchor.occurrence_id
      || item.registration_id !== anchor.registration_id || item.reservation_id !== anchor.reservation_id)) {
    return fail(res, 422, 'Os comprovantes devem pertencer ao mesmo pagamento.')
  }
  if (uploads.some(item => !['created', 'submitted'].includes(item.status)
    || (item.status === 'created' && new Date(item.expires_at).getTime() <= Date.now()))) {
    return fail(res, 409, 'Um envio expirou. Reabra o pagamento para tentar novamente.')
  }
  const fileEntries = []
  for (const requested of requestedFiles) {
    const currentUpload = uploadsById.get(requested.uploadId)
    const fileName = safePaymentFileName(requested.fileName)
    const { data: storedFile, error: downloadError } = await supabase.storage
      .from(PAYMENT_PROOF_BUCKET).download(currentUpload.storage_path)
    if (downloadError) throw new Error(downloadError.message)
    const fileBuffer = Buffer.from(await storedFile.arrayBuffer())
    let inspected
    try {
      inspected = inspectPaymentProof(fileBuffer, requested.contentType)
    } catch (error) {
      const cleanup = await supabase.storage.from(PAYMENT_PROOF_BUCKET).remove([currentUpload.storage_path])
      if (cleanup.error) {
        await enqueuePaymentStorageCleanup(currentUpload.storage_path)
        logRequest(req, 'payment_proof.invalid_upload_cleanup_failed', { code: cleanup.error.name }, 'error')
      }
      await result(supabase.from('payment_uploads').update({ status: 'expired' }).eq('id', currentUpload.id))
      return fail(res, 422, `${fileName}: ${error.message}`)
    }
    fileEntries.push({
      uploadId: currentUpload.id,
      fileName,
      contentType: inspected.contentType,
      fileSize: inspected.size,
      sha256: hash(fileBuffer)
    })
  }
  try {
    validatePaymentProofBatch(fileEntries)
  } catch (error) {
    return fail(res, 422, error.message)
  }

  const hashes = [...new Set(fileEntries.map(file => file.sha256))]
  const [existingProofs, existingAttachments] = await Promise.all([
    result(supabase.from('payment_proofs').select('registration_id,sha256').in('sha256', hashes)),
    result(supabase.from('payment_proof_attachments').select('payment_proof_id,sha256').in('sha256', hashes))
  ])
  const attachmentProofIds = [...new Set(existingAttachments.map(file => file.payment_proof_id))]
  const attachmentProofs = attachmentProofIds.length
    ? await result(supabase.from('payment_proofs').select('id,registration_id').in('id', attachmentProofIds))
    : []
  const attachmentRegistrationByProof = new Map(attachmentProofs.map(proof => [proof.id, proof.registration_id]))
  const previous = anchor.registration_id
    ? await result(supabase.from('payment_proofs').select('storage_path')
      .eq('registration_id', anchor.registration_id).maybeSingle())
    : null
  const seenHashes = new Set()
  const submissionFiles = fileEntries.map(file => {
    const duplicateHash = seenHashes.has(file.sha256)
      || existingProofs.some(proof => proof.sha256 === file.sha256 && proof.registration_id !== anchor.registration_id)
      || existingAttachments.some(attachment => attachment.sha256 === file.sha256
        && attachmentRegistrationByProof.get(attachment.payment_proof_id) !== anchor.registration_id)
    seenHashes.add(file.sha256)
    return {
      upload_id: file.uploadId,
      file_name: file.fileName,
      content_type: file.contentType,
      file_size: file.fileSize,
      sha256: file.sha256,
      duplicate_hash: duplicateHash
    }
  })
  const [submission] = await rpc('submit_payment_proofs_batch', {
    p_primary_upload_id: fileEntries[0].uploadId,
    p_person_id: req.user.id,
    p_files: submissionFiles,
    p_comment: comment
  })
  let cleanupWarning = false
  const primaryUpload = uploadsById.get(fileEntries[0].uploadId)
  if (previous?.storage_path && previous.storage_path !== primaryUpload.storage_path) {
    const cleanup = await supabase.storage.from(PAYMENT_PROOF_BUCKET).remove([previous.storage_path])
    if (cleanup.error) {
      await enqueuePaymentStorageCleanup(previous.storage_path)
      cleanupWarning = true
      logRequest(req, 'payment_proof.previous_file_cleanup_failed', { code: cleanup.error.name }, 'error')
    }
  }
  res.status(201).json({ ...submission, cleanupWarning })
}))

app.post('/api/occurrences/:id/join', auth, requirePerson, wrap(async (req, res) => {
  const occurrence = await result(supabase.from('occurrences').select('price_cents')
    .eq('id', req.params.id).maybeSingle())
  if (!occurrence) return fail(res, 404, 'Evento não encontrado.')
  if (occurrence.price_cents > 0) {
    let registration
    try {
      ;[registration] = await rpc('join_paid_waitlist', {
        p_occurrence_id: req.params.id, p_person_id: req.user.id
      })
    } catch (error) {
      if (error?.message === 'WAITLIST_AVAILABLE') {
        return fail(res, 409, 'Há uma vaga disponível. Continue para iniciar o pagamento.', 'WAITLIST_AVAILABLE')
      }
      throw error
    }
    return res.status(201).json({ situation: registration?.situation })
  }
  const resultRows = await rpc('join_occurrence', {
    p_occurrence_id: req.params.id, p_person_id: req.user.id
  })
  res.status(201).json({ situation: resultRows[0]?.situation })
}))

app.post('/api/occurrences/:id/leave', auth, requirePerson, wrap(async (req, res) => {
  const promotedPersonId = await rpc('leave_occurrence', {
    p_occurrence_id: req.params.id, p_person_id: req.user.id
  })
  res.json({ ok: true, promoted: Boolean(promotedPersonId) })
}))

app.post('/api/registrations/:id/notice-seen', auth, requirePerson, wrap(async (req, res) => {
  const { data, error } = await supabase.from('registrations').update({ notice_seen: true })
    .eq('id', req.params.id).eq('person_id', req.user.id).select('id').maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) return fail(res, 404, 'Aviso não encontrado.')
  res.json({ ok: true })
}))

app.patch('/api/profile', auth, requirePerson, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim()
  if (!hasFirstAndLastName(name)) return fail(res, 400, 'Informe seu nome e sobrenome.')
  if (name.length < 2 || name.length > 100) return fail(res, 400, 'Informe seu nome completo.')
  await result(supabase.from('people').update({ name }).eq('id', req.user.id))
  await recordAudit('person', req.user.id, 'update_profile', 'person', req.user.id)
  res.json({ ok: true })
}))

app.patch(['/api/profile/password', '/api/profile/pin'], auth, requirePerson, wrap(async (req, res) => {
  const person = await result(supabase.from('people').select('pin_hash').eq('id', req.user.id).single())
  const currentPassword = req.body.currentPassword ?? req.body.currentPin
  const newPassword = req.body.newPassword ?? req.body.newPin
  if (typeof currentPassword !== 'string' || !(await bcrypt.compare(currentPassword, person.pin_hash)) ||
      !isValidPersonPassword(newPassword)) {
    return fail(res, 400, 'Confira a senha atual e informe uma senha válida (mínimo 6 caracteres, não apenas espaços e máximo de 72 bytes).')
  }
  await result(supabase.from('people').update({
    pin_hash: await bcrypt.hash(newPassword, 12), pin_reset_required: false
  }).eq('id', req.user.id))
  await recordAudit('person', req.user.id, 'change_password', 'person', req.user.id)
  res.json({ ok: true })
}))

app.get('/api/admin/events', auth, requireOrganizer, wrap(async (_req, res) => {
  const occurrences = await result(supabase.from('occurrences')
    .select('*,events!inner(id,name,modality_id,type,weekday,start_time,end_time,active,modalities!inner(id,name,slug,archived_at))')
    .eq('events.active', true).order('starts_at', { ascending: false }))
  const registrations = await registrationsByOccurrence(occurrences.map((occurrence) => occurrence.id))
  const [reservations, proofs] = await Promise.all([
    reservationsByOccurrence(occurrences.map((occurrence) => occurrence.id)),
    proofStatusesByRegistration(registrations.map((registration) => registration.id))
  ])
  const events = occurrences.map((occurrence) => {
    const { events: event, ...row } = occurrence
    return withCounts({ ...row, event_id: event.id, name: event.name,
      modality_id: event.modality_id, modality: event.modalities.name,
      modality_archived_at: event.modalities.archived_at,
      type: event.type, weekday: event.weekday, start_time: event.start_time, end_time: event.end_time,
      image_url: eventImageUrl(row.image_path) },
    registrations, null, reservations, proofs)
  })
  res.json({ events })
}))

app.post('/api/admin/event-images/upload', auth, requireOrganizer, wrap(async (req, res) => {
  const contentType = req.body.contentType
  if (!EVENT_IMAGE_TYPES.has(contentType)) return fail(res, 422, 'Escolha uma foto JPG, PNG ou WEBP.')
  const storageApiKey = process.env.SUPABASE_ANON_KEY?.trim()
  if (!storageApiKey) {
    return fail(res, 503, 'O envio de fotos está indisponível. Peça ao owner para configurar o Supabase no servidor.')
  }
  const storagePath = `staged/${req.user.id}/${randomUUID()}`
  const { data, error } = await supabase.storage.from(EVENT_IMAGE_BUCKET)
    .createSignedUploadUrl(storagePath, { upsert: false })
  if (error) throw new Error(error.message)
  const uploadUrl = new URL(
    data.signedUrl.replace(/^\//, ''),
    `${process.env.SUPABASE_URL.replace(/\/+$/, '')}/storage/v1/`
  ).toString()
  res.status(201).json({ storagePath, uploadUrl, storageApiKey, maxFileSizeBytes: MAX_EVENT_IMAGE_BYTES })
}))

app.post('/api/admin/event-images/cleanup', auth, requireOrganizer, wrap(async (req, res) => {
  const storagePath = req.body.storagePath
  if (!isStagedEventImagePath(storagePath, req.user.id)) {
    return fail(res, 422, 'A foto informada não pode ser removida.')
  }
  const removed = await cleanupUnusedEventImage(storagePath)
  res.json({ ok: true, removed })
}))

app.post('/api/admin/events', auth, requireOrganizer, wrap(async (req, res) => {
  const input = req.body
  const name = String(input.name || '').trim()
  const notes = typeof input.notes === 'string' ? input.notes.trim() : ''
  const modalityId = String(input.modality_id || '').trim()
  const startTime = normalizeTime(input.startTime)
  const endTime = normalizeTime(input.endTime)
  const seats = Number(input.seats)
  const cutoff = Number(input.cutoffHours ?? 5)
  const price = Number(input.price)
  if (name.length < 2 || name.length > 120 || !modalityId ||
      !startTime || !endTime ||
      !Number.isInteger(seats) || seats < 1 || seats > 1000 || !Number.isInteger(cutoff) || cutoff < 0 || cutoff > 168 ||
      !Number.isSafeInteger(money(price)) || price < 0 || !['recorrente', 'sazonal'].includes(input.type) ||
      notes.length > MAX_EVENT_NOTES_LENGTH || (input.notes !== undefined && typeof input.notes !== 'string')) {
    return fail(res, 400, 'Confira os dados do evento e tente novamente.')
  }
  const imagePath = await resolveEventImagePath(input.imagePath, req.user.id)
  if (imagePath === null) return fail(res, 422, 'A foto não é válida ou não pertence a este envio.')
  const recurring = input.type === 'recorrente'
  const weekday = Number(input.weekday)
  if (recurring && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) return fail(res, 400, 'Escolha o dia da semana.')
  const date = recurring ? nextWeekday(weekday) : String(input.date || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (!recurring && date < localDate())) return fail(res, 400, 'Escolha uma data futura válida.')
  const times = occurrenceTimes(date, startTime, endTime)
  if (!times || new Date(times.starts_at) <= new Date()) return fail(res, 400, 'O horário do evento precisa ser futuro.')

  const modality = await result(supabase.from('modalities').select('id,archived_at').eq('id', modalityId).maybeSingle())
  if (!modality) return fail(res, 400, 'Selecione uma modalidade válida.')
  if (modality.archived_at) return fail(res, 409, 'Reative a modalidade antes de usá-la em um evento.')
  const pixKey = String(input.pixKey || '').trim().slice(0, 200)
  const defaults = await paymentDefaults()
  const reservationMinutes = Number(input.paymentReservationMinutes ?? defaults.reservationMinutes)
  const proofRetentionDays = Number(input.proofRetentionDays ?? defaults.retentionDays)
  const proofResubmitHours = Number(input.proofResubmitHours ?? defaults.resubmitHours)
  if (!Number.isInteger(reservationMinutes) || reservationMinutes < 1 || reservationMinutes > 60 ||
      !Number.isInteger(proofRetentionDays) || proofRetentionDays < 1 || proofRetentionDays > 3650 ||
      !Number.isInteger(proofResubmitHours) || proofResubmitHours < 1 || proofResubmitHours > 720) {
    return fail(res, 400, 'Confira os prazos de reserva, retenção e reenvio.')
  }
  if (money(price) > 0 && (!pixKey && !await setting('default_pix'))) {
    return fail(res, 400, 'Informe uma chave Pix no evento ou configure a chave padrão do owner.')
  }
  if (money(price) > 0 && (!defaults.recipientName || !defaults.recipientCity)) {
    return fail(res, 400, 'O owner precisa configurar o nome do recebedor e a cidade antes de publicar eventos pagos.')
  }
  const location = normalizeLocation(input)
  if (!location) return fail(res, 400, 'Informe a referência completa do local (até 200 caracteres).')
  const event = await result(supabase.from('events').insert({
    name, modality_id: modality.id, type: input.type, weekday: recurring ? weekday : null,
    start_time: startTime, end_time: endTime, seats, price_cents: money(price),
    pix_key: pixKey, ...location, cutoff_hours: cutoff, notes, image_path: imagePath,
    payment_reservation_minutes: reservationMinutes,
    proof_retention_days: proofRetentionDays,
    proof_resubmit_hours: proofResubmitHours
  }).select().single())
  try {
    await result(supabase.from('occurrences').insert({
      event_id: event.id, ...times, seats, price_cents: money(price),
      pix_key: pixKey || await setting('default_pix'), ...location, cutoff_hours: cutoff, notes,
      image_path: imagePath,
      payment_reservation_minutes: reservationMinutes,
      proof_retention_days: proofRetentionDays,
      proof_resubmit_hours: proofResubmitHours
    }))
    await recordAudit('organizer', req.user.id, 'create_event', 'event', event.id, { name, type: event.type })
  } catch (error) {
    await supabase.from('events').delete().eq('id', event.id)
    if (imagePath) await cleanupUnusedEventImage(imagePath)
    throw error
  }
  res.status(201).json({ ok: true })
}))

app.patch('/api/admin/occurrences/:id', auth, requireOrganizer, wrap(async (req, res) => {
  const input = req.body
  const occurrence = await result(supabase.from('occurrences').select('*,events!inner(id,name,modality_id,type,weekday,image_path,modalities!inner(archived_at))')
    .eq('id', req.params.id).maybeSingle())
  if (!occurrence) return fail(res, 404, 'Evento não encontrado.')
  if (occurrence.starts_at <= now()) return fail(res, 409, 'Ocorrências passadas ou já iniciadas não podem ser editadas.')
  const name = String(input.name || '').trim()
  const notes = typeof input.notes === 'string' ? input.notes.trim() : ''
  const modalityId = String(input.modality_id || '').trim()
  const startTime = normalizeTime(input.startTime)
  const endTime = normalizeTime(input.endTime)
  const seats = Number(input.seats)
  const cutoff = Number(input.cutoffHours)
  const price = Number(input.price)
  const recurring = occurrence.events.type === 'recorrente'
  const weekday = Number(input.weekday)
  const invalidFields = [
    ...(name.length < 2 || name.length > 120 ? ['name'] : []),
    ...(!modalityId ? ['modality_id'] : []),
    ...(!startTime ? ['startTime'] : []),
    ...(!endTime ? ['endTime'] : []),
    ...(!Number.isInteger(seats) || seats < 1 || seats > 1000 ? ['seats'] : []),
    ...(!Number.isInteger(cutoff) || cutoff < 0 || cutoff > 168 ? ['cutoffHours'] : []),
    ...(!Number.isSafeInteger(money(price)) || price < 0 ? ['price'] : []),
    ...(notes.length > MAX_EVENT_NOTES_LENGTH || (input.notes !== undefined && typeof input.notes !== 'string') ? ['notes'] : []),
    ...(recurring && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) ? ['weekday'] : [])
  ]
  if (invalidFields.length) {
    logRequest(req, 'event.edit.validation_failed', { fields: invalidFields }, 'warn')
    return fail(res, 400, 'Confira os dados do evento e tente novamente.')
  }
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(occurrence.starts_at))
  const times = occurrenceTimes(date, startTime, endTime)
  if (!times || new Date(times.starts_at) <= new Date()) return fail(res, 400, 'O novo horário precisa ser futuro.')
  const confirmed = await result(supabase.from('registrations').select('id')
    .eq('occurrence_id', occurrence.id).eq('situation', 'confirmed'))
  if (confirmed.length > seats) return fail(res, 409, `Há ${confirmed.length} pessoas confirmadas. O limite não pode ser menor que esse número.`)

  const modality = await result(supabase.from('modalities').select('id,archived_at').eq('id', modalityId).maybeSingle())
  if (!modality) return fail(res, 400, 'Selecione uma modalidade válida.')
  if (modality.archived_at && modality.id !== occurrence.events.modality_id) {
    return fail(res, 409, 'Reative a modalidade antes de usá-la em outro evento.')
  }
  const pixKey = String(input.pixKey || '').trim().slice(0, 200)
  const defaults = await paymentDefaults()
  const reservationMinutes = Number(input.paymentReservationMinutes ?? occurrence.payment_reservation_minutes ?? defaults.reservationMinutes)
  const proofRetentionDays = Number(input.proofRetentionDays ?? occurrence.proof_retention_days ?? defaults.retentionDays)
  const proofResubmitHours = Number(input.proofResubmitHours ?? occurrence.proof_resubmit_hours ?? defaults.resubmitHours)
  if (!Number.isInteger(reservationMinutes) || reservationMinutes < 1 || reservationMinutes > 60 ||
      !Number.isInteger(proofRetentionDays) || proofRetentionDays < 1 || proofRetentionDays > 3650 ||
      !Number.isInteger(proofResubmitHours) || proofResubmitHours < 1 || proofResubmitHours > 720) {
    return fail(res, 400, 'Confira os prazos de reserva, retenção e reenvio.')
  }
  if (money(price) > 0 && (!pixKey && !await setting('default_pix'))) {
    return fail(res, 400, 'Informe uma chave Pix no evento ou configure a chave padrão do owner.')
  }
  if (money(price) > 0 && (!defaults.recipientName || !defaults.recipientCity)) {
    return fail(res, 400, 'O owner precisa configurar o nome do recebedor e a cidade antes de publicar eventos pagos.')
  }
  const location = normalizeLocation(input)
  if (!location) return fail(res, 400, 'Informe a referência completa do local (até 200 caracteres).')
  const oldImagePaths = [...new Set([occurrence.image_path, occurrence.events.image_path].filter(Boolean))]
  const imagePath = input.imagePath === undefined
    ? occurrence.image_path || ''
    : await resolveEventImagePath(input.imagePath, req.user.id, oldImagePaths)
  if (imagePath === null) return fail(res, 422, 'A foto não é válida ou não pertence a este envio.')
  const { events: event } = occurrence
  const updateOccurrence = await supabase.from('occurrences').update({
    ...times, seats, price_cents: money(price), pix_key: pixKey || await setting('default_pix'),
    ...location, cutoff_hours: cutoff, notes, image_path: imagePath,
    payment_reservation_minutes: reservationMinutes,
    proof_retention_days: proofRetentionDays,
    proof_resubmit_hours: proofResubmitHours
  }).eq('id', occurrence.id)
  if (updateOccurrence.error) throw new Error(updateOccurrence.error.message)
  const updateEvent = await supabase.from('events').update({
    name, modality_id: modality.id, weekday: recurring ? weekday : null,
    start_time: startTime, end_time: endTime,
    seats, price_cents: money(price), pix_key: pixKey, ...location, cutoff_hours: cutoff, notes,
    image_path: imagePath,
    payment_reservation_minutes: reservationMinutes,
    proof_retention_days: proofRetentionDays,
    proof_resubmit_hours: proofResubmitHours
  }).eq('id', event.id)
  if (updateEvent.error) throw new Error(updateEvent.error.message)
  for (const oldPath of oldImagePaths) {
    if (oldPath !== imagePath) await cleanupUnusedEventImage(oldPath)
  }
  await recordAudit('organizer', req.user.id, 'edit_event', 'event', event.id, { occurrence_id: occurrence.id, name })
  res.json({ ok: true })
}))

app.patch('/api/admin/events/:id/close', auth, requireOrganizer, wrap(async (req, res) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) {
    return fail(res, 404, 'Evento não encontrado.')
  }
  const event = await result(supabase.from('events').select('id,name,active').eq('id', req.params.id).maybeSingle())
  if (!event) return fail(res, 404, 'Evento não encontrado.')
  const closedAt = now()
  const futureOpenOccurrences = await result(supabase.from('occurrences').select('id')
    .eq('event_id', event.id).eq('open', true).gt('starts_at', closedAt).limit(1))
  if (!event.active && !futureOpenOccurrences.length) {
    return res.json({ ok: true, alreadyClosed: true })
  }

  if (event.active) {
    await result(supabase.from('events').update({ active: false }).eq('id', event.id))
  }
  if (futureOpenOccurrences.length) {
    await result(supabase.from('occurrences').update({ open: false })
      .eq('event_id', event.id).eq('open', true).gt('starts_at', closedAt))
  }
  const creator = await eventCreator(event.id)
  await recordAudit('organizer', req.user.id, 'close_event_series', 'event', event.id, {
    name: event.name,
    ...(creator ? { created_by_id: creator.id, created_by_name: creator.name } : {})
  })
  res.json({ ok: true, alreadyClosed: false })
}))

app.patch('/api/admin/registrations/:id/payment', auth, requireOrganizer, wrap(async (req, res) => {
  if (typeof req.body.paid !== 'boolean') return fail(res, 400, 'Informe o novo status do pagamento.')
  await rpc('set_registration_payment', {
    p_registration_id: req.params.id, p_paid: req.body.paid, p_organizer_id: req.user.id
  })
  res.json({ ok: true })
}))

app.get('/api/admin/registrations/:id/proof-url', auth, requireOrganizer, wrap(async (req, res) => {
  const proof = await result(supabase.from('payment_proofs')
    .select('id,storage_path,status,file_name,content_type,duplicate_hash')
    .eq('registration_id', req.params.id).maybeSingle())
  if (!proof || proof.status === 'removed' || proof.status === 'expired') {
    return fail(res, 404, 'Comprovante não encontrado.')
  }
  const attachments = await result(supabase.from('payment_proof_attachments')
    .select('storage_path,file_name,content_type,duplicate_hash')
    .eq('payment_proof_id', proof.id).order('created_at'))
  const storedFiles = [
    { storage_path: proof.storage_path, file_name: proof.file_name,
      content_type: proof.content_type, duplicate_hash: proof.duplicate_hash },
    ...attachments
  ].filter(file => file.storage_path)
  if (!storedFiles.length) return fail(res, 404, 'Os arquivos deste comprovante não estão mais disponíveis.')
  const files = await Promise.all(storedFiles.map(async file => {
    const [signed, downloadable] = await Promise.all([
      supabase.storage.from(PAYMENT_PROOF_BUCKET)
        .createSignedUrl(file.storage_path, PAYMENT_PROOF_URL_TTL_SECONDS),
      supabase.storage.from(PAYMENT_PROOF_BUCKET)
        .createSignedUrl(file.storage_path, PAYMENT_PROOF_URL_TTL_SECONDS, { download: file.file_name })
    ])
    if (signed.error) throw new Error(signed.error.message)
    if (downloadable.error) throw new Error(downloadable.error.message)
    return {
      url: signed.data.signedUrl, downloadUrl: downloadable.data.signedUrl,
      fileName: file.file_name, contentType: file.content_type,
      duplicateHash: file.duplicate_hash
    }
  }))
  res.json({ ...files[0], files, expiresIn: PAYMENT_PROOF_URL_TTL_SECONDS })
}))

app.patch('/api/admin/registrations/:id/proof', auth, requireOrganizer, wrap(async (req, res) => {
  if (typeof req.body.approved !== 'boolean') return fail(res, 400, 'Informe se o comprovante foi aprovado ou recusado.')
  await rpc('decide_payment_proof', {
    p_registration_id: req.params.id,
    p_organizer_id: req.user.id,
    p_approved: req.body.approved,
    p_reason: String(req.body.reason || '')
  })
  res.json({ ok: true })
}))

app.delete('/api/admin/registrations/:id/proof', auth, requireOrganizer, wrap(async (req, res) => {
  const storagePath = await rpc('remove_payment_proof', {
    p_registration_id: req.params.id, p_organizer_id: req.user.id
  })
  if (storagePath) {
    const cleanup = await supabase.storage.from(PAYMENT_PROOF_BUCKET).remove([storagePath])
    if (cleanup.error) {
      await enqueuePaymentStorageCleanup(storagePath)
      logRequest(req, 'payment_proof.removal_storage_cleanup_failed', { code: cleanup.error.name }, 'error')
      return fail(res, 503, 'O comprovante foi removido da lista e a limpeza do arquivo foi agendada.')
    }
  }
  res.json({ ok: true })
}))

app.delete('/api/admin/registrations/:id', auth, requireOrganizer, wrap(async (req, res) => {
  const promotedPersonId = await rpc('remove_registration', {
    p_registration_id: req.params.id, p_organizer_id: req.user.id
  })
  res.json({ ok: true, promoted: Boolean(promotedPersonId) })
}))

app.post('/api/admin/occurrences/:occurrenceId/waitlist/:registrationId/reserve', auth, requireOrganizer, wrap(async (req, res) => {
  if (req.body.overridePriority !== undefined && typeof req.body.overridePriority !== 'boolean') {
    return fail(res, 400, 'A confirmação para alterar a prioridade é inválida.')
  }
  const [reservation] = await rpc('reserve_waitlist_registration', {
    p_registration_id: req.params.registrationId,
    p_organizer_id: req.user.id,
    p_override_priority: req.body.overridePriority === true
  })
  if (!reservation) return fail(res, 409, 'Não foi possível iniciar a reserva para esta pessoa.')
  res.status(201).json({
    reservationId: reservation.reservation_id,
    expiresAt: reservation.expires_at
  })
}))

app.delete('/api/admin/payment-reservations/:id', auth, requireOrganizer, wrap(async (req, res) => {
  await rpc('cancel_payment_reservation', {
    p_reservation_id: req.params.id,
    p_organizer_id: req.user.id
  })
  res.json({ ok: true })
}))

app.patch('/api/admin/registrations/:id/wait-position', auth, requireOrganizer, wrap(async (req, res) => {
  if (!Number.isInteger(req.body.position)) return fail(res, 400, 'Informe uma posição inteira da fila.')
  await rpc('reorder_waitlist_registration', {
    p_registration_id: req.params.id,
    p_organizer_id: req.user.id,
    p_new_position: req.body.position
  })
  res.json({ ok: true })
}))

app.get('/api/admin/people', auth, requireOrganizer, wrap(async (_req, res) => {
  const people = await result(supabase.from('people').select('id,name,phone,created_at,last_seen').order('name'))
  res.json({ people })
}))

app.post('/api/admin/people/:id/reset-pin', auth, requireOrganizer, wrap(async (req, res) => {
  const person = await result(supabase.from('people').select('id').eq('id', req.params.id).maybeSingle())
  if (!person) return fail(res, 404, 'Pessoa não encontrada.')
  const temporaryPassword = String(randomInt(100000, 1000000))
  await result(supabase.from('people').update({
    pin_hash: await bcrypt.hash(temporaryPassword, 12), pin_reset_required: true
  }).eq('id', person.id))
  await recordAudit('organizer', req.user.id, 'reset_pin', 'person', person.id)
  res.json({ temporaryPassword })
}))

app.delete('/api/admin/people/:id', auth, requireOrganizer, wrap(async (req, res) => {
  await rpc('remove_person', { p_person_id: req.params.id, p_organizer_id: req.user.id })
  res.json({ ok: true })
}))

app.get('/api/admin/audit', auth, requireOrganizer, wrap(async (_req, res) => {
  const entries = await result(supabase.from('audit').select('*').order('created_at', { ascending: false }).limit(300))
  const organizerIds = [...new Set(entries.filter((entry) => entry.actor_kind === 'organizer').map((entry) => entry.actor_id).filter(Boolean))]
  const personIds = [...new Set(entries.filter((entry) => entry.actor_kind === 'person').map((entry) => entry.actor_id).filter(Boolean))]
  const [organizers, people] = await Promise.all([
    organizerIds.length ? result(supabase.from('organizers').select('id,name').in('id', organizerIds)) : [],
    personIds.length ? result(supabase.from('people').select('id,name').in('id', personIds)) : []
  ])
  const names = new Map([...organizers, ...people].map((person) => [person.id, person.name]))
  res.json({ entries: entries.map((entry) => ({ ...entry, actor_name: names.get(entry.actor_id) || entry.actor_kind })) })
}))

app.get('/api/internal/payment-proof-cleanup', wrap(async (req, res) => {
  const secret = process.env.CRON_SECRET
  if (!secret) return fail(res, 503, 'A limpeza automática de comprovantes não está configurada.')
  const supplied = Buffer.from(req.get('authorization') || '')
  const expected = Buffer.from(`Bearer ${secret}`)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return fail(res, 403, 'Acesso não autorizado.')
  }

  const expiredReservations = await rpc('expire_payment_reservations', {})
  const proofs = await reportPages(() => supabase.from('payment_proofs')
    .select('id,registration_id,storage_path')
    .not('storage_path', 'is', null).order('submitted_at', { ascending: true }))
  const registrationIds = [...new Set(proofs.map(proof => proof.registration_id))]
  const registrations = registrationIds.length
    ? await result(supabase.from('registrations').select('id,occurrence_id').in('id', registrationIds))
    : []
  const occurrenceIds = [...new Set(registrations.map(registration => registration.occurrence_id))]
  const occurrences = occurrenceIds.length
    ? await result(supabase.from('occurrences').select('id,ends_at,proof_retention_days').in('id', occurrenceIds))
    : []
  const occurrenceById = new Map(occurrences.map(occurrence => [occurrence.id, occurrence]))
  const registrationById = new Map(registrations.map(registration => [registration.id, registration]))
  const expiredProofs = proofs.filter(proof => {
    const registration = registrationById.get(proof.registration_id)
    const occurrence = occurrenceById.get(registration?.occurrence_id)
    if (!occurrence) return false
    return new Date(occurrence.ends_at).getTime() + occurrence.proof_retention_days * 86400000 <= Date.now()
  })
  const expiredAttachments = expiredProofs.length
    ? await result(supabase.from('payment_proof_attachments').select('id,storage_path')
      .in('payment_proof_id', expiredProofs.map(proof => proof.id)).not('storage_path', 'is', null))
    : []

  const expiredUploads = await result(supabase.from('payment_uploads')
    .select('id,storage_path').eq('status', 'created').lte('expires_at', now()).limit(500))
  const queued = await result(supabase.from('payment_storage_cleanup_queue')
    .select('storage_path').order('created_at').limit(500))
  const storagePaths = [...new Set([
    ...expiredProofs.map(proof => proof.storage_path),
    ...expiredAttachments.map(attachment => attachment.storage_path),
    ...expiredUploads.map(upload => upload.storage_path),
    ...queued.map(row => row.storage_path)
  ].filter(Boolean))]
  for (let offset = 0; offset < storagePaths.length; offset += 100) {
    const removed = await supabase.storage.from(PAYMENT_PROOF_BUCKET).remove(storagePaths.slice(offset, offset + 100))
    if (removed.error) throw new Error(removed.error.message)
  }

  const cleanedAt = now()
  if (expiredAttachments.length) {
    await result(supabase.from('payment_proof_attachments').update({ storage_path: null })
      .in('id', expiredAttachments.map(attachment => attachment.id)))
  }
  if (expiredProofs.length) {
    await result(supabase.from('payment_proofs').update({
      storage_path: null, status: 'expired', storage_deleted_at: cleanedAt, updated_at: cleanedAt
    }).in('id', expiredProofs.map(proof => proof.id)))
    await result(supabase.from('audit').insert(expiredProofs.map(proof => ({
      actor_kind: 'system', actor_id: null, action: 'expire_payment_proof',
      target_kind: 'registration', target_id: proof.registration_id,
      details: { reason: 'retention_period_elapsed' }
    }))))
  }
  if (expiredUploads.length) {
    await result(supabase.from('payment_uploads').update({ status: 'expired' })
      .in('id', expiredUploads.map(upload => upload.id)))
  }
  if (storagePaths.length) {
    await result(supabase.from('payment_storage_cleanup_queue').delete()
      .in('storage_path', storagePaths))
  }
  await result(supabase.from('payment_reservations').update({ status: 'expired' })
    .eq('status', 'active').lte('expires_at', cleanedAt))
  logRequest(req, 'payment_proof.cleanup.completed', {
    proofs: expiredProofs.length, uploads: expiredUploads.length,
    reservations: expiredReservations, storageObjects: storagePaths.length
  })
  res.json({
    proofs: expiredProofs.length, uploads: expiredUploads.length,
    reservations: expiredReservations, storageObjects: storagePaths.length
  })
}))

app.get('/api/owner/organizers', auth, requireOwner, wrap(async (_req, res) => {
  const [organizers, invitations, whatsapp, defaultPix, defaults] = await Promise.all([
    result(supabase.from('organizers').select('id,name,email,role,created_at').eq('active', true).order('role').order('name')),
    result(supabase.from('invitations').select('id,email,role,expires_at,created_at')
      .is('used_at', null).is('cancelled_at', null).gt('expires_at', now()).order('created_at', { ascending: false })),
    setting('owner_whatsapp'), setting('default_pix'), paymentDefaults()
  ])
  res.json({ organizers, invitations, whatsapp, defaultPix, ...defaults })
}))

app.post('/api/owner/invitations', auth, requireOwner, wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Informe um e-mail válido que ainda não tenha acesso.')
  const organizer = await result(supabase.from('organizers').select('id').ilike('email', email).maybeSingle())
  if (organizer) return fail(res, 400, 'Informe um e-mail válido que ainda não tenha acesso.')
  const inviteToken = await rpc('create_admin_invitation', { p_email: email, p_owner_id: req.user.id })
  logRequest(req, 'invitation.admin.created')
  res.status(201).json({ link: `${req.protocol}://${req.get('host')}/?convite=${encodeURIComponent(inviteToken)}` })
}))

app.delete('/api/owner/invitations/:id', auth, requireOwner, wrap(async (req, res) => {
  await rpc('cancel_invitation', { p_invitation_id: req.params.id, p_owner_id: req.user.id })
  res.json({ ok: true })
}))

app.delete('/api/owner/organizers/:id', auth, requireOwner, wrap(async (req, res) => {
  await rpc('remove_organizer', { p_organizer_id: req.params.id, p_owner_id: req.user.id })
  res.json({ ok: true })
}))

app.patch('/api/owner/settings', auth, requireOwner, wrap(async (req, res) => {
  await rpc('update_payment_settings', {
    p_owner_id: req.user.id,
    p_whatsapp: String(req.body.whatsapp || ''),
    p_default_pix: String(req.body.defaultPix || ''),
    p_pix_recipient_name: String(req.body.recipientName || ''),
    p_pix_recipient_city: String(req.body.recipientCity || ''),
    p_reservation_minutes: Number(req.body.reservationMinutes),
    p_proof_retention_days: Number(req.body.retentionDays),
    p_proof_resubmit_hours: Number(req.body.resubmitHours)
  })
  res.json({ ok: true })
}))

app.use('/api', (req, res) => {
  const path = req.originalUrl.split('?')[0]
  const matchedLayer = app._router.stack.find(layer =>
    layer.route && layer.route.path !== '*' && layer.match(path)
  )
  if (matchedLayer) {
    req.logRouteParams = Object.fromEntries(Object.entries(matchedLayer.params || {})
      .map(([name, value]) => [name, name === 'token' ? '[redacted]' : value]))
    const allowedMethods = Object.keys(matchedLayer.route.methods)
      .filter(method => matchedLayer.route.methods[method])
      .map(method => method.toUpperCase())
    if (allowedMethods.includes('GET') && !allowedMethods.includes('HEAD')) allowedMethods.push('HEAD')
    res.setHeader('Allow', allowedMethods.join(', '))
    return fail(res, 405, 'Este método não é permitido para esta rota.')
  }
  fail(res, 404, 'Rota da API não encontrada.', 'ROUTE_NOT_FOUND')
})

let recurrenceBusy = false
async function runRecurrenceJob() {
  if (recurrenceBusy) return
  recurrenceBusy = true
  const startedAt = process.hrtime.bigint()
  log('info', 'recurrence.started')
  try {
    await rpc('create_due_recurring_occurrences')
    log('info', 'recurrence.completed', {
      durationMs: Number(process.hrtime.bigint() - startedAt) / 1e6
    })
  } catch (error) {
    log('error', 'recurrence.failed', errorDetails(error))
  } finally { recurrenceBusy = false }
}
if (process.env.VERCEL !== '1') {
  const recurrenceTimer = setInterval(() => {
    void runRecurrenceJob()
  }, 60 * 60 * 1000)
  recurrenceTimer.unref()
  void runRecurrenceJob()
} else {
  log('info', 'recurrence.disabled', { reason: 'serverless_runtime' })
}

const dist = resolve('dist')
if (existsSync(dist)) {
  app.use(express.static(dist))
  app.get('*', (req, res, next) => req.path.startsWith('/api/') ? next() : res.sendFile(resolve(dist, 'index.html')))
}
app.use((error, req, res, _next) => {
  const mappedStatus = error.code === '42501' ? 403
    : error.code === 'P0002' ? 404
      : error.code === '23505' || error.code === '23514' || error.code === 'P0001' ? 409
        : error.code === '22023' ? 422 : null
  const rawStatus = mappedStatus || (Number.isInteger(error.status) && error.status >= 400 && error.status < 500 ? error.status : 500)
  const status = rawStatus === 400 ? 422 : rawStatus
  const errorCode = status === 409 && error.code === '23505' && /lista deste evento/i.test(error.message)
    ? 'ALREADY_REGISTERED'
    : errorCodeFor(status)
  const safeMessage = status === 500 ? 'Não foi possível concluir. Tente novamente.' : error.message
  res.locals.apiErrorCode = errorCode
  res.locals.apiErrorMessage = error.message
  log('error', 'api.error', {
    requestId: req.requestId,
    method: req.method,
    path: requestPath(req),
    status,
    errorCode,
    ...errorDetails(error)
  })
  if (res.headersSent) return
  res.status(status).json({
    error: { code: errorCode, message: safeMessage },
    requestId: req.requestId
  })
})
if (process.env.VERCEL !== '1') {
  app.listen(port, () => log('info', 'server.started', { port, environment: production ? 'production' : 'development' }))
}

export default app
