import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { isValidPersonPassword } from '../shared/person-password-utils.js'
import { LOCATION_REFERENCE_GUIDANCE } from '../shared/location-copy.js'
import { MAX_PAYMENT_PROOF_BYTES, MAX_PAYMENT_PROOF_FILES, MAX_PAYMENT_PROOF_TOTAL_BYTES, paymentProofMime } from '../shared/payment-proof-limits.js'
import { eventDisplayName, hasFirstAndLastName } from '../shared/person-name-utils.js'
import { MAX_EVENT_IMAGE_BYTES, MAX_EVENT_NOTES_LENGTH } from '../shared/event-image-limits.js'
import './styles.css'

type User = { id: string; name: string; phone?: string; email?: string; role?: 'owner' | 'admin'; kind: 'person' | 'organizer'; pinResetRequired?: boolean }
type TermsVersion = { version: string; terms_text: string; image_terms_text: string; effective_at: string }
type PaymentDefaults = {
  ownerWhatsapp: string; defaultPix: string; recipientName: string; recipientCity: string
  reservationMinutes: number; retentionDays: number; resubmitHours: number
}
type Modality = { id: string; name: string; slug: string; archived_at?: string | null; created_at?: string; event_count?: number }
type ModalityPreview = { normalized: { name: string; slug: string }; exact: Modality | null; similar: Modality[] }
type EventItem = {
  id: string; event_id: string; name: string; modality_id: string; modality: string; type: 'recorrente' | 'sazonal';
  modality_archived_at?: string | null
  starts_at: string; ends_at: string; seats: number; price_cents: number; pix_key: string; location: string;
  location_place_id?: string;
  notes?: string; image_path?: string; image_url?: string;
  cutoff_hours: number; confirmed_count: number; waiting_count: number; paid_count: number;
  awaiting_payment_count?: number; reserved_count?: number; available_count?: number
  payment_reservation_minutes?: number; proof_retention_days?: number; proof_resubmit_hours?: number
  payment_proof_status?: string; payment_proof_comment?: string; payment_proof_refusal_reason?: string
  payment_proof_resubmit_until?: string; my_situation?: string;
  my_wait_position?: number; my_payment?: string; closedForJoin?: boolean
  has_waitlist?: boolean; offered_count?: number; my_waitlist_offered?: boolean
  my_reservation_expires_at?: string
  occurrence_id?: string; notice_seen?: number; promoted_at?: string
  weekday?: number; start_time?: string; end_time?: string
  open?: boolean
  series_active?: boolean
  created_by_name?: string
}
type Registration = {
  id: string; name: string; person_id: string; phone?: string; situation: string; payment: string;
  wait_position: number | null; notice_seen: number; promoted_at?: string
  waitlist_offered_at?: string; waitlist_snoozed_at?: string
  payment_proof_status?: string; payment_proof_comment?: string
  payment_proof_refusal_reason?: string; payment_proof_resubmit_until?: string
  payment_proof_duplicate_hash?: boolean; payment_proof_file_name?: string; payment_proof_content_type?: string
  payment_proof_file_count?: number
}
type PaymentReservationRow = {id:string;person_id:string;name:string;expires_at:string;registration_id?:string}
type OccurrenceDetail = { occurrence: EventItem; registrations: Registration[]; reservations:PaymentReservationRow[]; my_reservation?:{id:string;expires_at:string;registration_id?:string}|null; closedForJoin: boolean; ownerName: string; ownerWhatsapp: string }
type PaymentUpload = { uploadId: string; uploadUrl: string; token: string; storageApiKey: string; expiresAt: string }
type ProofFileView = {url:string;downloadUrl:string;fileName:string;contentType:string;duplicateHash?:boolean}
type PaymentSession = {
  occurrenceId: string; registrationId?: string; reservationId?: string; expiresAt: string
  pixKey: string; upload: PaymentUpload; resubmission: boolean; existingRegistration: boolean
}

type GooglePlacePrediction = { placeId: string }
type GooglePlaceSelectEvent = Event & { placePrediction: GooglePlacePrediction }
type GooglePlaceAutocomplete = HTMLElement & {
  placeholder: string
  requestedLanguage: string
  requestedRegion: string
  includedRegionCodes: string[]
}
type GooglePlacesLibrary = {
  PlaceAutocompleteElement: new () => GooglePlaceAutocomplete
}
type GoogleMapsLibraryLoader = {
  importLibrary: (library: 'places') => Promise<GooglePlacesLibrary>
}

declare global {
  interface Window {
    google?: { maps?: GoogleMapsLibraryLoader }
    __ethosGoogleMapsReady?: () => void
  }
}

let googlePlacesPromise: Promise<GooglePlacesLibrary> | null = null

function loadGooglePlaces(apiKey: string): Promise<GooglePlacesLibrary> {
  const maps = window.google?.maps
  if (maps) return maps.importLibrary('places')
  if (!googlePlacesPromise) {
    googlePlacesPromise = new Promise<GooglePlacesLibrary>((resolve, reject) => {
      const script = document.createElement('script')
      window.__ethosGoogleMapsReady = () => {
        delete window.__ethosGoogleMapsReady
        const loader = window.google?.maps
        if (!loader) {
          reject(new Error('A biblioteca do Google Maps não foi carregada.'))
          return
        }
        void loader.importLibrary('places').then(resolve, reject)
      }
      script.async = true
      script.defer = true
      script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&loading=async&callback=__ethosGoogleMapsReady&language=pt-BR&region=BR`
      script.onerror = () => {
        delete window.__ethosGoogleMapsReady
        script.remove()
        reject(new Error('Não foi possível carregar o Google Maps.'))
      }
      document.head.appendChild(script)
    }).catch(error => {
      googlePlacesPromise = null
      throw error
    })
  }
  const pendingLoad = googlePlacesPromise
  if (!pendingLoad) throw new Error('Não foi possível iniciar o Google Maps.')
  return pendingLoad
}

function locationLabel(event: EventItem) {
  return event.location || (event.location_place_id ? 'Local selecionado no Google Maps' : 'Local a combinar')
}

function mapsSearchUrl(event: EventItem) {
  if (!event.location && !event.location_place_id) return ''
  const params = new URLSearchParams({ api: '1', query: event.location || 'Local do evento' })
  if (event.location_place_id) params.set('query_place_id', event.location_place_id)
  return `https://www.google.com/maps/search/?${params.toString()}`
}

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly requestId: string | null,
    readonly retryable: boolean
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function api<T = Record<string, unknown>>(path: string, init: Omit<RequestInit, 'body'> & { body?: unknown } = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      ...init, credentials: 'same-origin',
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
    })
  } catch {
    throw new ApiError('Não foi possível conectar. Tente novamente.', 0, 'NETWORK_ERROR', null, true)
  }
  const result = await response.json().catch(() => null) as {
    error?: string | { code?: string; message?: string }
    requestId?: string
  } | null
  if (!response.ok) {
    const requestId = response.headers.get('X-Request-Id') || result?.requestId || null
    const error = result?.error
    const code = typeof error === 'object' && error && typeof error.code === 'string'
      ? error.code
      : 'API_ERROR'
    const serverMessage = typeof error === 'string' ? error
      : typeof error === 'object' && error && typeof error.message === 'string' ? error.message : ''
    const messages: Record<number, string> = {
      401: 'Sua sessão expirou. Entre novamente.',
      403: 'Você não tem permissão para realizar esta ação.',
      404: code === 'ROUTE_NOT_FOUND' ? 'Este endereço da API não existe.' : 'O evento ou recurso não foi encontrado.',
      405: 'Esta ação não está disponível para a rota solicitada.',
      409: code === 'ALREADY_REGISTERED' ? 'Você já está inscrito neste evento.' : 'Não foi possível concluir por causa de um conflito.',
      422: 'Confira os dados informados e tente novamente.',
      429: 'Muitas tentativas. Aguarde antes de tentar novamente.',
      500: 'O serviço está temporariamente indisponível. Tente novamente.',
      503: 'O serviço está temporariamente indisponível. Tente novamente.'
    }
    const message = serverMessage || messages[response.status] || 'Não foi possível concluir a solicitação.'
    const codeSuffix = requestId ? ` (código ${requestId.slice(0, 8)})` : ''
    throw new ApiError(
      `${message}${codeSuffix}`,
      response.status,
      code,
      requestId,
      response.status === 0 || response.status >= 500 || response.status === 429
    )
  }
  return result as T
}
const money = (cents: number) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(cents / 100)
const eventPriceLabel = (event: EventItem) => event.price_cents === 0 ? 'Gratuito' : money(event.price_cents)
const formatDate = (value: string, options: Intl.DateTimeFormatOptions = { weekday: 'short', day: '2-digit', month: '2-digit' }) =>
  new Intl.DateTimeFormat('pt-BR', { ...options, timeZone: 'America/Sao_Paulo' }).format(new Date(value)).replace('.', '')
const formatTime = (value: string) => new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(new Date(value)).replace(':00', 'h').replace(':', 'h')
const localDateInput = (value: string) => new Intl.DateTimeFormat('en-CA', { year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/Sao_Paulo' }).format(new Date(value))
const fullDuration = (start: string, end: string) => {
  const mins = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 60000)
  const hours = Math.floor(mins / 60)
  const rest = mins % 60
  return hours ? `${hours}h${rest ? `${rest}` : ''}` : `${rest}min`
}
const timeRange = (event: EventItem) => `${formatTime(event.starts_at)}–${formatTime(event.ends_at)} · ${fullDuration(event.starts_at, event.ends_at)}`
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
function reportableOccurrenceCounts(events:EventItem[]) {
  const today = localDateInput(new Date().toISOString())
  const now = Date.now()
  return events.reduce<Record<string, number>>((counts, event) => {
    if (event.open && event.series_active !== false && localDateInput(event.starts_at) >= today && new Date(event.ends_at).getTime() > now) {
      counts[event.modality_id] = (counts[event.modality_id] || 0) + 1
    }
    return counts
  }, {})
}
function isOccurrenceReportable(event:EventItem) {
  return Boolean(reportableOccurrenceCounts([event])[event.modality_id])
}

function Icon({ name }: { name: 'calendar' | 'list' | 'person' | 'arrow' | 'check' | 'empty' | 'close' | 'copy' | 'search' | 'back' | 'plus' | 'clock' | 'pin' }) {
  const paths: Record<string, React.ReactNode> = {
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
    list: <><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" /></>,
    person: <><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></>,
    arrow: <><path d="M5 12h14M13 6l6 6-6 6" /></>,
    check: <path d="m5 12 4 4L19 6" />,
    empty: <circle cx="12" cy="12" r="8" />,
    close: <path d="m6 6 12 12M18 6 6 18" />,
    copy: <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" /></>,
    search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></>,
    back: <><path d="m15 18-6-6 6-6" /><path d="M9 12h12" /></>,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
    pin: <><path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" /><circle cx="12" cy="10" r="2.5" /></>
  }
  return <svg aria-hidden="true" viewBox="0 0 24 24" className="icon" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}

function App() {
  const [user, setUser] = useState<User | null>(null)
  const [screen, setScreen] = useState('events')
  const [events, setEvents] = useState<EventItem[]>([])
  const [modalities, setModalities] = useState<Modality[]>([])
  const [mine, setMine] = useState<EventItem[]>([])
  const [detail, setDetail] = useState<OccurrenceDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailCanRetry, setDetailCanRetry] = useState(false)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [filter, setFilter] = useState('all')
  const [mineTab, setMineTab] = useState<'upcoming'|'past'>('upcoming')
  const [search, setSearch] = useState('')
  const [people, setPeople] = useState<{id:string;name:string;phone:string}[]>([])
  const [history, setHistory] = useState<{id:string;actor_id:string;actor_name:string;action:string;target_kind:string;created_at:string;details:Record<string,string>}[]>([])
  const [organizers, setOrganizers] = useState<{id:string;name:string;email:string;role:string}[]>([])
  const [invitations, setInvitations] = useState<{id:string;email:string;role:string;expires_at:string}[]>([])
  const [ownerSettings, setOwnerSettings] = useState({
    whatsapp:'', defaultPix:'', recipientName:'', recipientCity:'',
    reservationMinutes:10, retentionDays:90, resubmitHours:72
  })
  const [paymentDefaults, setPaymentDefaults] = useState<PaymentDefaults>({
    ownerWhatsapp:'', defaultPix:'', recipientName:'', recipientCity:'',
    reservationMinutes:10, retentionDays:90, resubmitHours:72
  })
  const [paymentEvent, setPaymentEvent] = useState<EventItem | null>(null)
  const [paymentSession, setPaymentSession] = useState<PaymentSession | null>(null)
  const [paymentReturnScreen, setPaymentReturnScreen] = useState('detail')
  const [proofPreview, setProofPreview] = useState<{files:ProofFileView[];activeIndex:number}|null>(null)
  const [inviteLink, setInviteLink] = useState('')
  const [modal, setModal] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [detailOccurrenceId, setDetailOccurrenceId] = useState('')
  const [editingEvent, setEditingEvent] = useState<EventItem | null>(null)
  const [modalityReturnScreen, setModalityReturnScreen] = useState('')
  const [preferredModalityId, setPreferredModalityId] = useState('')
  const [exportingReportKey, setExportingReportKey] = useState('')

  const notify = (message: string) => { setToast(message); window.setTimeout(() => setToast(''), 3500) }
  const createModality = async (name:string) => {
    const result = await api<{modality:Modality;created:boolean}>('/admin/modalities', { method:'POST', body:{name} })
    setPreferredModalityId(result.modality.id)
    await loadModalities()
    return result
  }
  const useModality = async (modality:Modality) => {
    if (modality.archived_at) {
      await api(`/admin/modalities/${modality.id}/status`, { method:'PATCH', body:{archived:false} })
      await loadModalities()
      notify(`${modality.name} foi reativada e selecionada.`)
    }
    setPreferredModalityId(modality.id)
    return modality
  }
  const openModalityManager = (returnScreen = '') => {
    setModalityReturnScreen(returnScreen)
    setScreen('modalities')
  }
  const closeModalityManager = () => {
    setScreen(modalityReturnScreen || 'admin')
    setModalityReturnScreen('')
  }
  const loadEvents = useCallback(async () => {
    const result = await api<{events:EventItem[]}>('/events')
    setEvents(result.events)
  }, [])
  const loadMine = useCallback(async () => {
    const result = await api<{registrations:EventItem[]}>('/my-registrations')
    setMine(result.registrations)
  }, [])
  const loadModalities = useCallback(async () => {
    const result = user?.kind === 'organizer'
      ? await api<{modalities:Modality[]}>('/admin/modalities')
      : await api<{modalities:Modality[]}>('/modalities')
    setModalities(result.modalities)
  }, [user])
  const loadPaymentDefaults = useCallback(async () => {
    const config = await api<PaymentDefaults>('/payment-config')
    setPaymentDefaults(config)
  }, [])
  const refresh = useCallback(async () => {
    if (!user) return
    try {
      await loadPaymentDefaults()
      await loadModalities()
      if (user.kind === 'person') { await loadEvents(); await loadMine() }
      else {
        const result = await api<{events:EventItem[]}>('/admin/events')
        setEvents(result.events)
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Falha ao carregar os eventos.') }
  }, [loadEvents, loadMine, loadModalities, loadPaymentDefaults, user])

  useEffect(() => {
    let active = true
    if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js').catch(error => console.warn('PWA indisponível neste navegador:', error))
    api<{user:User|null}>('/me').then(({user: current}) => { if (active && current) setUser(current) }).catch(e => { if (active) setError(e instanceof Error ? e.message : 'Não foi possível carregar sua sessão.') }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [])
  useEffect(() => { if (user) void refresh() }, [user, refresh])
  useEffect(() => { if (user?.kind === 'organizer' && screen === 'events') setScreen('admin') }, [screen, user])
  useEffect(() => { if (user?.kind === 'person' && user.pinResetRequired) setScreen('profile') }, [user])
  useEffect(() => {
    if (user?.kind === 'organizer' && screen === 'people') void api<{people:typeof people}>('/admin/people').then(r => setPeople(r.people)).catch(e => setError(e.message))
    if (user?.kind === 'organizer' && screen === 'history') void api<{entries:typeof history}>('/admin/audit').then(r => setHistory(r.entries)).catch(e => setError(e.message))
    if (user?.role === 'owner' && screen === 'organizers') void api<{
      organizers:typeof organizers;invitations:typeof invitations;whatsapp:string;defaultPix:string
      recipientName:string;recipientCity:string;reservationMinutes:number;retentionDays:number;resubmitHours:number
    }>('/owner/organizers').then(r => {
      setOrganizers(r.organizers); setInvitations(r.invitations)
      setOwnerSettings({
        whatsapp:r.whatsapp, defaultPix:r.defaultPix, recipientName:r.recipientName, recipientCity:r.recipientCity,
        reservationMinutes:r.reservationMinutes, retentionDays:r.retentionDays, resubmitHours:r.resubmitHours
      })
    }).catch(e => setError(e.message))
  }, [user, screen])

  async function openEvent(item: Pick<EventItem, 'id'>) {
    setDetailOccurrenceId(item.id)
    setScreen('detail')
    setDetail(null)
    setDetailError('')
    setDetailCanRetry(false)
    setDetailLoading(true)
    try { setDetail(await api<OccurrenceDetail>(`/occurrences/${encodeURIComponent(item.id)}`)) }
    catch (error) {
      const failure = error instanceof ApiError ? error : null
      const message = error instanceof Error ? error.message : 'Não foi possível abrir o evento.'
      console.error(JSON.stringify({
        event: 'occurrence.detail.failed',
        query: 'GET /api/occurrences/:id',
        requestId: failure?.requestId || null,
        status: failure?.status || null,
        errorName: failure?.name || 'Error',
        errorMessage: message
      }))
      setDetailError(message)
      setDetailCanRetry(failure?.retryable ?? true)
    } finally { setDetailLoading(false) }
  }
  async function startPayment(item: EventItem, mode: 'new' | 'resubmission' | 'promoted' = 'new') {
    setError('')
    setPaymentEvent(item)
    setPaymentSession(null)
    setPaymentReturnScreen(screen)
    try {
      if (mode !== 'new') {
        const upload = await api<PaymentUpload & { pixKey:string }>(`/registrations/${encodeURIComponent(item.id)}/proof-upload`, { method:'POST' })
        setPaymentSession({
          occurrenceId: item.occurrence_id || item.id,
          registrationId: item.id,
          expiresAt: upload.expiresAt,
          pixKey: upload.pixKey,
          upload,
          resubmission: mode === 'resubmission',
          existingRegistration: true
        })
      } else {
        const started = await api<{
          reservationId:string;expiresAt:string;pixKey:string;upload:PaymentUpload
        }>(`/occurrences/${encodeURIComponent(item.id)}/payment-reservation`, { method:'POST' })
        setPaymentSession({
          occurrenceId: item.id, reservationId: started.reservationId, expiresAt: started.expiresAt,
          pixKey: started.pixKey, upload: started.upload, resubmission:false, existingRegistration:false
        })
      }
      setScreen('payment')
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'EVENT_FULL') {
        setModal('payment-full')
        return
      }
      if (failure instanceof ApiError && failure.code === 'WAITLIST_PRIORITY') {
        try {
          await api(`/occurrences/${encodeURIComponent(item.occurrence_id || item.id)}/join`, { method:'POST' })
          notify('A lista de espera tem prioridade. Você entrou no final da fila.')
          await refresh()
        } catch (joinFailure) {
          if (joinFailure instanceof ApiError && joinFailure.code === 'WAITLIST_AVAILABLE') {
            await startPayment(item)
            return
          }
          setError(joinFailure instanceof Error ? joinFailure.message : 'Não foi possível entrar na lista de espera.')
        }
        return
      }
      setError(failure instanceof Error ? failure.message : 'Não foi possível iniciar o pagamento.')
    }
  }
  async function submitPaymentProof(uploadId:string, files:{uploadId:string;fileName:string;contentType:string}[], comment:string) {
    const completed = await api<{cleanupWarning:boolean}>(`/payment-uploads/${encodeURIComponent(uploadId)}/complete`, {
      method:'POST', body:{files,comment}
    })
    await refresh()
    return completed
  }
  function joinEvent(item:EventItem) {
    if (item.my_reservation_expires_at) {
      void startPayment(item)
      return
    }
    if (item.price_cents > 0 && (item.available_count ?? 0) > 0 && !item.has_waitlist) {
      void startPayment(item)
      return
    }
    void (async () => {
      try {
        await api(`/occurrences/${encodeURIComponent(item.id)}/join`, { method:'POST' })
        notify(item.price_cents > 0 ? 'Você entrou na lista de espera.' : 'Sua inscrição foi registrada!')
        await refresh()
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === 'WAITLIST_AVAILABLE') {
          void startPayment(item)
          return
        }
        setError(failure instanceof Error ? failure.message : 'Não foi possível concluir a inscrição.')
      }
    })()
  }
  async function previewPaymentProof(registration:Registration) {
    try {
      const proof = await api<{files:ProofFileView[]}>(
        `/admin/registrations/${encodeURIComponent(registration.id)}/proof-url`
      )
      setProofPreview({files:proof.files,activeIndex:0})
    } catch (failure) {
      setError(failure instanceof Error?failure.message:'Não foi possível abrir o comprovante.')
    }
  }
  function decidePaymentProof(registration:Registration, approved:boolean) {
    let reason=''
    if(!approved) {
      const entered=window.prompt('Informe o motivo da recusa (a pessoa poderá reenviar dentro do prazo do evento).')
      if(entered===null)return
      reason=entered.trim()
      if(!reason){setError('Informe o motivo da recusa.');return}
    }
    void handle(()=>api(`/admin/registrations/${encodeURIComponent(registration.id)}/proof`,{
      method:'PATCH',body:{approved,reason}
    }),approved?'Comprovante aprovado e pagamento confirmado.':'Comprovante recusado.')
  }
  function removePaymentProof(registration:Registration) {
    if(!confirm('Remover o comprovante desta inscrição? A inscrição continuará pendente e poderá ser marcada como pagamento manual.'))return
    void handle(()=>api(`/admin/registrations/${encodeURIComponent(registration.id)}/proof`,{method:'DELETE'}),
      'Comprovante removido.')
  }
  async function handle(action: () => Promise<unknown>, success: string, reload = true) {
    setError('')
    try {
      await action()
      notify(success)
      if (reload) {
        await refresh()
        if (screen === 'detail') await openEvent({ id: detailOccurrenceId })
        if (user?.kind === 'organizer' && screen === 'people') setPeople((await api<{people:typeof people}>('/admin/people')).people)
        if (user?.role === 'owner' && screen === 'organizers') {
          const result = await api<{
            organizers:typeof organizers;invitations:typeof invitations;whatsapp:string;defaultPix:string
            recipientName:string;recipientCity:string;reservationMinutes:number;retentionDays:number;resubmitHours:number
          }>('/owner/organizers')
          setOrganizers(result.organizers); setInvitations(result.invitations)
          setOwnerSettings({
            whatsapp:result.whatsapp, defaultPix:result.defaultPix, recipientName:result.recipientName,
            recipientCity:result.recipientCity, reservationMinutes:result.reservationMinutes,
            retentionDays:result.retentionDays, resubmitHours:result.resubmitHours
          })
        }
      }
      return true
    }
    catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível concluir. Tente novamente.'); return false }
  }
  async function saveEventForm(data:Record<string,unknown>, path:string, method:'POST'|'PATCH', success:string) {
    const payload={...data}
    const imageFile=payload.imageFile
    delete payload.imageFile
    let stagedPath=''
    if(imageFile instanceof File){
      stagedPath=await uploadEventImage(imageFile)
      payload.imagePath=stagedPath
    }
    const saved=await handle(()=>api(path,{method,body:payload}),success)
    if(!saved&&stagedPath)await cleanupStagedEventImage(stagedPath)
    return saved
  }
  async function downloadReport(path:string, reportKey:string) {
    setExportingReportKey(reportKey)
    setError('')
    try {
      let response:Response
      try {
        response = await fetch(path, {
          credentials: 'same-origin'
        })
      } catch {
        throw new ApiError('Não foi possível conectar. Tente novamente.', 0, 'NETWORK_ERROR', null, true)
      }
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as {
          error?: string | { code?: string; message?: string }
          requestId?: string
        } | null
        const requestId = response.headers.get('X-Request-Id') || payload?.requestId || null
        const errorValue = payload?.error
        const code = typeof errorValue === 'object' && errorValue && typeof errorValue.code === 'string'
          ? errorValue.code : ''
        const serverMessage = typeof errorValue === 'string' ? errorValue
          : typeof errorValue === 'object' && errorValue && typeof errorValue.message === 'string'
            ? errorValue.message : ''
        const message = code === 'REPORT_NO_OCCURRENCES'
          ? reportKey.startsWith('occurrence:')
            ? 'Este evento não está elegível para exportação.'
            : 'Não há eventos elegíveis para exportar.'
          : serverMessage || (response.status === 401
            ? 'Sua sessão expirou. Entre novamente.'
            : response.status === 403
              ? 'Você não tem permissão para exportar este relatório.'
              : response.status === 504
                ? 'A geração do relatório pode ter atingido o limite de tempo da função serverless.'
              : 'Não foi possível gerar o relatório. Tente novamente.')
        throw new ApiError(
          `${message}${requestId ? ` (código ${requestId.slice(0, 8)})` : ''}`,
          response.status,
          code || 'REPORT_ERROR',
          requestId,
          response.status >= 500
        )
      }

      const requestId = response.headers.get('X-Request-Id')
      if (!response.headers.get('Content-Type')?.toLowerCase().startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')) {
        throw new ApiError(
          `O serviço não retornou um arquivo Excel válido.${requestId ? ` (código ${requestId.slice(0, 8)})` : ''}`,
          response.status,
          'INVALID_REPORT_RESPONSE',
          requestId,
          false
        )
      }
      const blob = await response.blob()
      const filename = /filename="([^"]+)"/i.exec(response.headers.get('Content-Disposition') || '')?.[1]
        || 'ethos-relatorio.xlsx'
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      document.body.append(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      notify(response.headers.get('X-Report-Warning') === 'large'
        ? 'Relatório baixado. A geração deste arquivo grande pode atingir o limite de tempo da Vercel.'
        : 'Relatório baixado.')
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : 'Não foi possível gerar o relatório. Tente novamente.')
    } finally {
      setExportingReportKey('')
    }
  }
  async function exportModalityReport(modalityId:string) {
    return downloadReport(`/api/admin/modalities/${encodeURIComponent(modalityId)}/report.xlsx`, `modality:${modalityId}`)
  }
  async function exportOccurrenceReport(occurrenceId:string) {
    return downloadReport(`/api/admin/occurrences/${encodeURIComponent(occurrenceId)}/report.xlsx`, `occurrence:${occurrenceId}`)
  }
  async function closeEventSeries() {
    if (!detail) return
    const event = detail.occurrence
    setError('')
    try {
      const result = await api<{ok:boolean;alreadyClosed?:boolean}>(`/admin/events/${event.event_id}/close`, { method: 'PATCH' })
      const remainingEvents = events.filter(item => item.event_id !== event.event_id)
      setEvents(remainingEvents)
      if (filter !== 'all' && !remainingEvents.some(item => item.modality_id === filter)) setFilter('all')
      setScreen('admin')
      notify(result.alreadyClosed ? 'Este evento já estava encerrado.' : 'Série encerrada.')
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Não foi possível encerrar este evento. Tente novamente.')
    }
  }
  async function logout() { await api('/logout', { method: 'POST' }); setUser(null); setScreen('events'); setEvents([]); setMine([]) }

  const visibleEvents = events.filter(e => (filter === 'all' || e.modality_id === filter) && new Date(e.starts_at).getTime() > Date.now() - 86400000)
  const visibleAdminEvents = events.filter(event => filter === 'all' || event.modality_id === filter)
  const reportableCounts = reportableOccurrenceCounts(events)
  const adminModalities = [...new Map(events.map(event => [event.modality_id, {
    id: event.modality_id, name: event.modality
  }])).values()].sort((left, right) => left.name.localeCompare(right.name))
  const visibleMine = mine.filter(event => mineTab === 'upcoming' ? new Date(event.ends_at).getTime() >= Date.now() : new Date(event.ends_at).getTime() < Date.now())
  const visiblePeople = people.filter(p => `${p.name} ${p.phone}`.toLowerCase().includes(search.toLowerCase()))
  const selectedPerson = modal === 'remove-person' ? people.find(person => person.id === selectedId) : undefined

  if (busy) return <div className="loading-page"><img className="brand-mark" src="/somente-logo.svg" alt="Logo Ethos Tribo" width="54" height="54" /><p>Preparando seu próximo encontro…</p></div>
  if (!user) return <AuthScreen onLogin={setUser} />
  const organizer = user.kind === 'organizer'

  return <div className="app-shell">
    <header className="topbar">
      <button className="brand-small" onClick={() => setScreen(organizer ? 'admin' : 'events')} aria-label="Ir para o início"><img src="/somente-logo.svg" alt="" width="34" height="34" /></button>
      <div className="topbar-title"><strong>{organizer ? 'Painel do organizador' : `Olá, ${user.name.split(' ')[0]}!`}</strong><small>{organizer ? <span className="tag">{user.role === 'owner' ? 'Owner' : 'Admin'}</span> : 'Que bom ter você por aqui.'}</small></div>
      {organizer && <button className="text-button exit-button" onClick={() => void logout()}>Sair</button>}
    </header>

    {error && <div className="alert alert-error" role="alert">{error}<button onClick={() => setError('')} aria-label="Fechar aviso"><Icon name="close" /></button></div>}

    {user.kind === 'person' && screen === 'events' && <main className="page">
      <div className="page-heading"><div><p className="eyebrow">Bons encontros começam aqui</p><h1>Próximos eventos</h1></div><p className="subheading">Escolha seu próximo momento com a tribo.</p></div>
      <ModalityChips modalities={modalities} selected={filter} onSelect={setFilter} label="Filtrar por modalidade" />
      {visibleEvents.length ? <div className="event-grid">{visibleEvents.map(event => <EventCard key={event.id} event={event} onOpen={() => void openEvent(event)} onJoin={() => joinEvent(event)} person />)}</div>
        : <EmptyState title="Nenhum evento aberto agora." text="Volte em breve para ver os próximos encontros." />}
    </main>}

    {user.kind === 'person' && screen === 'mine' && <main className="page">
      <div className="page-heading"><p className="eyebrow">Sua agenda</p><h1>Meus eventos</h1><p className="subheading">Suas inscrições e os encontros que já viveu.</p></div>
      <div className="chips mine-tabs" role="tablist" aria-label="Filtrar meus eventos"><button role="tab" aria-selected={mineTab==='upcoming'} className={`chip ${mineTab==='upcoming'?'active':''}`} onClick={() => setMineTab('upcoming')}>Próximos</button><button role="tab" aria-selected={mineTab==='past'} className={`chip ${mineTab==='past'?'active':''}`} onClick={() => setMineTab('past')}>Anteriores</button></div>
      {mine.some(x => x.notice_seen === 0) && mine.filter(x => x.notice_seen === 0).map(event => <div className="promotion" key={event.id}><strong>Você subiu para a lista principal!</strong><p>{event.name} · {formatDate(event.starts_at)} às {formatTime(event.starts_at)}. {event.price_cents===0?'Sua inscrição está confirmada.':'Não se esqueça de fazer o Pix.'}</p><div className="button-row"><button className="button secondary small" onClick={() => void openEvent({...event,id:event.occurrence_id||event.id})}>Ver evento</button>{event.price_cents>0&&event.my_payment!=='paid'&&!event.payment_proof_status&&<button className="button primary small" onClick={() => void startPayment(event,'promoted')}>Enviar comprovante</button>}<button className="text-button" onClick={() => void handle(() => api(`/registrations/${event.id}/notice-seen`, { method: 'POST' }), 'Aviso dispensado.')}>Ok</button></div></div>)}
      {mine.filter(event => event.payment_proof_status && event.payment_proof_status !== 'removed').map(event => <div className={`proof-status ${event.payment_proof_status}`} key={`proof-${event.id}`}>
        <strong>{event.name} · {event.payment_proof_status === 'pending' ? 'Comprovante aguardando aprovação' : event.payment_proof_status === 'approved' ? 'Pagamento aprovado' : event.payment_proof_status === 'rejected' ? 'Comprovante recusado' : 'Comprovante expirado'}</strong>
        {event.payment_proof_refusal_reason && <p>Motivo da recusa: {event.payment_proof_refusal_reason}</p>}
        {event.payment_proof_resubmit_until && <p>Prazo para reenviar: {formatDate(event.payment_proof_resubmit_until,{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</p>}
        {event.payment_proof_status === 'rejected' && new Date(event.payment_proof_resubmit_until || 0).getTime() > Date.now() &&
          <button className="button secondary small" onClick={() => void startPayment(event,'resubmission')}>Reenviar comprovante</button>}
      </div>)}
      {visibleMine.length ? <div className="event-grid">{visibleMine.map(event => <EventCard key={event.id} event={event} onOpen={() => void openEvent({...event,id:event.occurrence_id||event.id})} onJoin={() => { if(event.my_reservation_expires_at)void startPayment(event) }} onLeave={() => { void openEvent({...event,id:event.occurrence_id||event.id}).then(() => setModal(event.my_payment==='paid'?'paid-leave':'leave')) }} person mine />)}</div>
        : <EmptyState title={mineTab==='upcoming'?'Você não tem eventos próximos.':'Nenhum evento anterior por aqui.'} text={mineTab==='upcoming'?'Veja os próximos encontros e encontre sua turma.':'Quando um encontro passar, ele aparecerá nesta lista.'} action={mineTab==='upcoming'?<button className="button primary" onClick={() => setScreen('events')}>Ver eventos</button>:undefined} />}
    </main>}

    {screen === 'detail' && <main className="page">
      <button className="back-button" onClick={() => setScreen(organizer ? 'admin' : 'events')}><Icon name="back" /> Voltar</button>
      {detailLoading ? <div className="skeleton-card" /> : detailError ? <div className="alert alert-error detail-load-error" role="alert"><span>{detailError}</span>{detailCanRetry && <button className="button secondary small" onClick={() => void openEvent({id:detailOccurrenceId})}>Tentar novamente</button>}</div> : !detail ? null : <EventDetail detail={detail} user={user}
        canExportReport={isOccurrenceReportable(detail.occurrence)}
        exportingReport={exportingReportKey === `occurrence:${detail.occurrence.id}`}
        onExportReport={() => void exportOccurrenceReport(detail.occurrence.id)}
        onJoin={() => joinEvent(detail.occurrence)}
        onAcceptOffer={() => void startPayment(detail.occurrence)}
        onLeave={() => { const r = detail.registrations.find(x => x.person_id === user.id); if (r?.payment === 'paid') setModal('paid-leave'); else setModal('leave') }}
        onPayment={(r, paid) => void handle(() => api(`/admin/registrations/${r.id}/payment`, { method: 'PATCH', body: { paid } }), paid ? 'Pagamento confirmado.' : 'Pagamento atualizado.')}
        onRemove={(r) => { setSelectedId(r.id); setModal('remove-registration') }}
        onReserveWaitlist={r => {
          const passesQueue = !r.waitlist_offered_at && detail.registrations.some(other =>
            other.situation === 'waitlist' && !other.waitlist_snoozed_at
              && (other.wait_position || 0) < (r.wait_position || 0)
          )
          const overridePriority = passesQueue && window.confirm(
            `Esta ação vai passar ${r.name} à frente de pessoas com maior prioridade na fila. O override ficará registrado no histórico. Continuar?`
          )
          if (passesQueue && !overridePriority) return
          void handle(() => api(`/admin/occurrences/${encodeURIComponent(detail.occurrence.id)}/waitlist/${encodeURIComponent(r.id)}/reserve`, {
            method:'POST', body:{ overridePriority }
          }), 'Reserva iniciada. A pessoa terá o prazo configurado para enviar o comprovante.')
        }}
        onCancelReservation={reservation => {
          if (!window.confirm(`Cancelar a reserva de ${reservation.name}? A vaga será oferecida à próxima pessoa elegível da fila.`)) return
          void handle(() => api(`/admin/payment-reservations/${encodeURIComponent(reservation.id)}`, {method:'DELETE'}),
            'Reserva cancelada; a fila foi atualizada.')
        }}
        onMoveWaitlist={r => {
          const position=Number(window.prompt(`Nova posição para ${r.name} (1–${detail.registrations.filter(entry=>entry.situation==='waitlist').length}):`,String(r.wait_position)))
          if(!Number.isInteger(position)||position<1)return
          const offersExist=detail.registrations.some(entry=>entry.situation==='waitlist'&&entry.waitlist_offered_at)
          const warnings=[r.wait_position!==null&&position<r.wait_position?`${r.name} passará à frente de outras pessoas da fila.`:'',offersExist?'As ofertas atuais serão revogadas e recalculadas.':''].filter(Boolean)
          if(warnings.length&&!window.confirm(`${warnings.join('\n')}\nA alteração será registrada no histórico. Continuar?`))return
          void handle(()=>api(`/admin/registrations/${encodeURIComponent(r.id)}/wait-position`,{
            method:'PATCH',body:{position}
          }),'Ordem da lista atualizada.')
        }}
        onProofView={r=>void previewPaymentProof(r)}
        onProofDecision={decidePaymentProof}
        onProofRemove={removePaymentProof}
        onClose={() => void closeEventSeries()} /> }
    </main>}

    {screen === 'payment' && paymentEvent && paymentSession && <PaymentFlow
      event={paymentEvent} session={paymentSession}
      userName={user.name} ownerWhatsapp={paymentDefaults.ownerWhatsapp}
      onSubmit={submitPaymentProof}
      onClose={()=>{setPaymentSession(null);setScreen(paymentReturnScreen)}}
      onMine={()=>{setPaymentSession(null);setScreen('mine');void refresh()}}
    />}

    {organizer && screen === 'admin' && <main className="page wide">
      <div className="admin-heading"><div><p className="eyebrow">Organização da tribo</p><h1>Eventos</h1></div><button className="button primary" onClick={() => {setPreferredModalityId('');setScreen('create-event')}}><Icon name="plus" /> Criar evento</button></div>
      <div className="admin-shortcuts"><button onClick={() => setScreen('people')}><Icon name="person" /> Pessoas</button><button onClick={() => setScreen('history')}><Icon name="list" /> Histórico de ações</button><button onClick={() => openModalityManager()}><Icon name="list" /> Modalidades</button>{user.role === 'owner' && <button onClick={() => setScreen('organizers')}><Icon name="person" /> Organizadores</button>}</div>
      <div className="admin-modality-controls"><ModalityChips modalities={adminModalities} selected={filter} onSelect={setFilter} label="Filtrar eventos por modalidade" />
        {filter !== 'all' && <div className="report-controls">
          <ReportButton disabled={!reportableCounts[filter]} loading={exportingReportKey === `modality:${filter}`} onClick={() => void exportModalityReport(filter)} />
        </div>}
      </div>
      {visibleAdminEvents.length ? <div className="admin-events">{visibleAdminEvents.map(event => <EventCard key={event.id} event={event} onOpen={() => void openEvent(event)} onJoin={() => {}} onEdit={() => { setPreferredModalityId(''); setEditingEvent(event); setScreen('edit-event') }} admin />)}</div> : <EmptyState title={events.length ? 'Nenhum evento nesta modalidade.' : 'Ainda não há eventos.'} text={events.length ? 'Escolha outra modalidade ou volte para Todos.' : 'Crie o primeiro evento da Ethos Tribo.'} action={events.length ? undefined : <button className="button primary" onClick={() => {setPreferredModalityId('');setScreen('create-event')}}>Criar evento</button>} />}
    </main>}

    {organizer && screen === 'modalities' && <main className="page wide"><button className="back-button" onClick={closeModalityManager}><Icon name="back" /> Voltar {modalityReturnScreen ? 'ao evento' : 'aos eventos'}</button><div className="page-heading"><p className="eyebrow">Organização da tribo</p><h1>Gerenciar modalidades</h1><p className="subheading">Crie, renomeie, arquive ou organize as modalidades associadas aos eventos.</p></div><ModalityManager modalities={modalities} reportableCounts={reportableCounts} exportingModalityId={exportingReportKey} onExport={exportModalityReport} isOwner={user.role === 'owner'} onPreview={name => api<ModalityPreview>(`/admin/modalities/preview?name=${encodeURIComponent(name)}`)} onCreate={createModality} onUse={useModality} onRename={(id,name) => handle(() => api(`/admin/modalities/${id}`, {method:'PATCH',body:{name}}), 'Modalidade renomeada.')} onToggle={(id,archived) => handle(() => api(`/admin/modalities/${id}/status`, {method:'PATCH',body:{archived}}), archived ? 'Modalidade arquivada.' : 'Modalidade reativada.')} onMerge={(id,targetId) => handle(() => api(`/admin/modalities/${id}/merge`, {method:'POST',body:{target_id:targetId}}), 'Modalidades mescladas.')} onDelete={id => handle(() => api(`/admin/modalities/${id}`, {method:'DELETE'}), 'Modalidade excluída.')} /></main>}

    {organizer && (screen === 'create-event' || (screen === 'modalities' && modalityReturnScreen === 'create-event')) && <main className="page wide" hidden={screen === 'modalities'}><button className="back-button" onClick={() => setScreen('admin')}><Icon name="back" /> Voltar aos eventos</button><EventForm paymentDefaults={paymentDefaults} modalities={modalities} preferredModalityId={preferredModalityId} onManageModalities={() => openModalityManager('create-event')} onSubmit={async data => { if(await saveEventForm(data,'/admin/events','POST','Evento publicado!')) setScreen('admin') }} /></main>}
    {organizer && editingEvent && (screen === 'edit-event' || (screen === 'modalities' && modalityReturnScreen === 'edit-event')) && <main className="page wide" hidden={screen === 'modalities'}><button className="back-button" onClick={() => setScreen('admin')}><Icon name="back" /> Voltar aos eventos</button><EventForm key={editingEvent.id} paymentDefaults={paymentDefaults} initial={editingEvent} modalities={modalities} preferredModalityId={preferredModalityId} onManageModalities={() => openModalityManager('edit-event')} onSubmit={async data => { if(await saveEventForm(data,`/admin/occurrences/${editingEvent.id}`,'PATCH','Evento atualizado!')) { setEditingEvent(null); setScreen('admin') } }} /></main>}

    {organizer && screen === 'people' && <main className="page wide"><button className="back-button" onClick={() => setScreen('admin')}><Icon name="back" /> Voltar ao painel</button><div className="page-heading"><p className="eyebrow">Comunidade</p><h1>Pessoas</h1><p className="subheading">Os telefones aparecem apenas para organizadores.</p></div><label className="search-field"><Icon name="search" /><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Buscar por nome ou telefone" /></label><div className="people-list">{visiblePeople.map(person => <div className="person-row" key={person.id}><div><strong>{person.name}</strong><span>{person.phone}</span></div><div className="button-row"><button className="button secondary small" onClick={() => void handle(async () => { const result = await api<{temporaryPassword:string}>(`/admin/people/${person.id}/reset-pin`, { method:'POST' }); window.alert(`Senha temporária: ${result.temporaryPassword}\\nCompartilhe com cuidado; a pessoa deve escolher uma nova senha.`) }, 'Senha redefinida.')}>Redefinir senha</button><button className="button danger small" onClick={() => { setSelectedId(person.id); setModal('remove-person') }}>Remover</button></div></div>)}</div></main>}

    {organizer && screen === 'history' && <main className="page wide"><button className="back-button" onClick={() => setScreen('admin')}><Icon name="back" /> Voltar ao painel</button><div className="page-heading"><p className="eyebrow">Transparência</p><h1>Histórico de ações</h1><p className="subheading">Ações sensíveis ficam registradas para consulta dos organizadores.</p></div><div className="history-list">{history.length ? history.map(item => <article className="history-item" key={item.id}><strong>{auditLabel(item.action)}</strong><p>{item.details?.person_name || item.details?.reason || item.details?.file_name || item.details?.name || item.details?.email || (item.details?.source ? `${item.details.source} → ${item.details.target} (${item.details.event_count} eventos)` : item.target_kind)}{item.action === 'manual_waitlist_reservation' && item.details?.override_priority ? ' · passou à frente da fila' : ''}</p><small>Por {item.actor_name} · {formatDate(item.created_at, { day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit' })}</small>{item.action === 'close_event_series' && item.details?.created_by_id && item.details.created_by_id !== item.actor_id && item.details.created_by_name && <small className="history-creator">Criado por {item.details.created_by_name}</small>}</article>) : <EmptyState title="Nenhuma ação registrada ainda." text="As ações importantes aparecerão aqui." />}</div></main>}

    {user.role === 'owner' && screen === 'organizers' && <main className="page wide"><button className="back-button" onClick={() => setScreen('admin')}><Icon name="back" /> Voltar ao painel</button><div className="admin-heading"><div><p className="eyebrow">Acesso da equipe</p><h1>Organizadores <span className="tag">Owner</span></h1></div><button className="button primary" onClick={() => setModal('invite')}><Icon name="plus" /> Convidar</button></div><p className="info-note">Admins gerenciam eventos, pagamentos e senhas dos participantes, mas não criam nem removem outros admins.</p><div className="people-list">{organizers.map(item => <div className="person-row" key={item.id}><div><strong>{item.name} {item.role === 'owner' && <span className="tag">Owner</span>}</strong><span>{item.email}</span></div>{item.role !== 'owner' && <button className="button danger small" onClick={() => void handle(() => api(`/owner/organizers/${item.id}`, { method:'DELETE' }), 'Acesso removido.')}>Remover acesso</button>}</div>)}</div><h2 className="section-title">Convites pendentes</h2>{invitations.map(invite => <div className="person-row" key={invite.id}><div><strong>{invite.email}</strong><span>Expira em {formatDate(invite.expires_at)}</span></div><div className="button-row"><button className="button secondary small" onClick={async () => { try { const result=await api<{link:string}>('/owner/invitations',{method:'POST',body:{email:invite.email}}); setInviteLink(result.link); const list=await api<{invitations:typeof invitations}>('/owner/organizers'); setInvitations(list.invitations); setModal('invite-link') } catch(e) { setError(e instanceof Error?e.message:'Não foi possível gerar outro convite.') } }}>Reenviar</button><button className="button secondary small" onClick={() => void handle(() => api(`/owner/invitations/${invite.id}`, { method:'DELETE' }), 'Convite cancelado.')}>Cancelar</button></div></div>)}<SettingsForm initial={ownerSettings} onSave={async settings => { await handle(() => api('/owner/settings', { method:'PATCH', body:settings }), 'Configurações atualizadas.') }} /><button className="text-button underlined" onClick={() => setScreen('history')}>Ver histórico de ações</button></main>}

    {user.kind === 'person' && screen === 'profile' && <Profile user={user} onSaveName={async name => { await handle(() => api('/profile', {method:'PATCH', body:{name} }), 'Perfil atualizado.'); setUser({...user,name}) }} onChangePassword={async (currentPassword,newPassword) => { if(!isValidPersonPassword(newPassword)){setError('A senha deve ter pelo menos 6 caracteres, não pode ser apenas espaços e deve usar no máximo 72 bytes.');return} try { await api('/profile/password', { method:'PATCH', body:{currentPassword,newPassword} }); notify('Senha alterada.'); setUser({...user,pinResetRequired:false}) } catch(e) { setError(e instanceof Error ? e.message : 'Não foi possível alterar a senha.') } }} onLogout={() => void logout()} />}

    {!organizer && !user.pinResetRequired && screen !== 'payment' && <nav className="bottom-nav" aria-label="Navegação principal"><button className={screen === 'events' || screen === 'detail' ? 'selected' : ''} onClick={() => setScreen('events')}><Icon name="calendar" /><span>Eventos</span></button><button className={screen === 'mine' ? 'selected' : ''} onClick={() => setScreen('mine')}><Icon name="list" /><span>Meus eventos</span></button><button className={screen === 'profile' ? 'selected' : ''} onClick={() => setScreen('profile')}><Icon name="person" /><span>Perfil</span></button></nav>}

    {toast && <div className="toast" role="status">{toast}</div>}
    {modal && modal !== 'payment-full' && <Modal onClose={() => setModal('')} title={modal === 'invite' ? 'Convidar organizador' : modal === 'paid-leave' ? 'Fale com o organizador' : modal === 'leave' ? 'Desistir da vaga?' : modal === 'remove-person' ? 'Remover pessoa?' : 'Remover inscrição?'}>
      {modal === 'invite' ? <form onSubmit={async e => { e.preventDefault(); const email = new FormData(e.currentTarget).get('email'); try { const result = await api<{link:string}>('/owner/invitations', { method:'POST', body:{email} }); setInviteLink(result.link); const list = await api<{invitations:typeof invitations}>('/owner/organizers'); setInvitations(list.invitations); setModal('invite-link') } catch(err) { setError((err as Error).message) } }}><label>E-mail do organizador<input name="email" type="email" required /></label><button className="button primary full">Gerar convite</button></form>
        : modal === 'invite-link' ? <div><p>Este convite é válido por 7 dias e pode ser usado uma vez.</p><input readOnly value={inviteLink} /><div className="button-row"><button className="button secondary" onClick={() => void navigator.clipboard.writeText(inviteLink).then(() => notify('Link copiado!'))}>Copiar link</button><a className="button primary" href={`https://wa.me/?text=${encodeURIComponent(inviteLink)}`} target="_blank" rel="noreferrer">Enviar no WhatsApp</a></div></div>
        : modal === 'paid-leave' ? <><p>Como você já pagou, a desistência e o reembolso são combinados com o organizador. Sua vaga só será liberada depois que ele confirmar.</p>{detail?.ownerWhatsapp && <a className="button primary full" href={`https://wa.me/${detail.ownerWhatsapp}?text=${encodeURIComponent(`Olá, ${detail.ownerName}! Sou ${user.name} e quero desistir do ${detail.occurrence.name} (${formatDate(detail.occurrence.starts_at)}, ${timeRange(detail.occurrence)}). Já fiz o pagamento e gostaria de pedir o reembolso.`)}`} target="_blank" rel="noreferrer">Falar com {detail.ownerName} no WhatsApp</a>}</>
        : <><p>{modal === 'leave' ? 'Você ainda não pagou e pode sair sem custo. Se mudar de ideia, pode entrar de novo antes do prazo.' : modal === 'remove-person' ? <><strong>{selectedPerson?.name}</strong> · {selectedPerson?.phone}<br/>A pessoa sairá de todas as listas, as vagas serão liberadas para a espera e o cadastro será apagado. Para voltar, ela precisará se cadastrar novamente.</> : 'A pessoa será removida desta lista. Se houver vaga, a primeira pessoa da espera sobe automaticamente.'}</p><div className="button-row"><button className="button secondary" onClick={() => setModal('')}>Cancelar</button><button className="button danger" onClick={() => { const selected = selectedId; const operation = modal === 'leave' ? api(`/occurrences/${detail?.occurrence.id}/leave`, {method:'POST'}) : modal === 'remove-person' ? api(`/admin/people/${selected}`, {method:'DELETE'}) : api(`/admin/registrations/${selected}`, {method:'DELETE'}); void handle(() => operation, 'Pronto.'); setModal('') }}>Confirmar</button></div></>}
    </Modal>}
    {modal === 'payment-full' && paymentEvent && <Modal title="Evento lotado" onClose={()=>setModal('')}>
    <p>As vagas foram ocupadas enquanto você iniciava o pagamento. Você pode entrar na lista de espera sem pagar.</p>
    <div className="button-row"><button className="button secondary" onClick={()=>setModal('')}>Agora não</button><button className="button primary" onClick={()=>void handle(
      ()=>api(`/occurrences/${encodeURIComponent(paymentEvent.id)}/join`,{method:'POST'}),
      'Você entrou na lista de espera.'
    ).then(done=>{if(done)setModal('')})}>Entrar na lista de espera</button></div>
    </Modal>}
    {proofPreview&&proofPreview.files[proofPreview.activeIndex]&&<Modal title={`Comprovantes · ${proofPreview.files.length} arquivo${proofPreview.files.length===1?'':'s'}`} onClose={()=>setProofPreview(null)}>
    <div className="proof-file-list">{proofPreview.files.map((file,index)=><button key={`${file.fileName}-${index}`} className={`text-button ${proofPreview.activeIndex===index?'active':''}`} onClick={()=>setProofPreview(current=>current?{...current,activeIndex:index}:current)}>{index+1}. {file.fileName}{file.duplicateHash?' · possível duplicado':''}</button>)}</div>
    {(()=>{const file=proofPreview.files[proofPreview.activeIndex];return <>
    <div className="proof-viewer-actions">
      <a className="button secondary small" href={file.url} target="_blank" rel="noopener noreferrer">Abrir em nova aba</a>
      <a className="button primary small" href={file.downloadUrl}>Baixar</a>
    </div>
    {file.contentType==='application/pdf'
      ?<iframe className="proof-document" title={`Comprovante PDF: ${file.fileName}`} src={file.url}/>
      :file.contentType.startsWith('image/')
        ?<img className="proof-image" src={file.url} alt={`Comprovante: ${file.fileName}`}/>
        :<p className="proof-unsupported">A pré-visualização deste formato não está disponível. Use “Abrir em nova aba” ou “Baixar”.</p>}
    </>})()}
    </Modal>}
  </div>
}

function AuthScreen({ onLogin }: { onLogin: (user: User) => void }) {
  const [mode, setMode] = useState<'login'|'signup'|'organizer'|'invite'>('login')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [phone, setPhone] = useState('')
  const [termsAccepted, setTermsAccepted] = useState(false)
  const [imageAuthorization, setImageAuthorization] = useState(false)
  const inviteToken = new URLSearchParams(location.search).get('convite') || ''
  useEffect(() => { if (inviteToken) { setMode('invite'); void api<{email:string}>(`/invitations/${encodeURIComponent(inviteToken)}`).then(result => setInviteEmail(result.email)).catch(e => setError(e.message)) } }, [inviteToken])
  useEffect(() => {
    setTermsAccepted(false)
    setImageAuthorization(false)
  }, [mode])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setBusy(true)
    const form = new FormData(event.currentTarget)
    const values = Object.fromEntries(form.entries())
    try {
      if (mode === 'signup' && !hasFirstAndLastName(String(values.name ?? ''))) {
        setError('Informe seu nome e sobrenome para criar o cadastro.')
        return
      }
      if ((mode === 'signup' || mode === 'login') &&
          (typeof values.password !== 'string' || !isValidPersonPassword(values.password))) {
        setError('A senha deve ter pelo menos 6 caracteres, não pode ser apenas espaços e deve usar no máximo 72 bytes.')
        return
      }
      if (mode === 'invite') { await api('/invitations/accept', {method:'POST',body:{...values,token:inviteToken}}); const me = await api<{user:User}>('/me'); onLogin(me.user); return }
      const path = mode === 'organizer' ? '/organizer/login' : mode === 'signup' ? '/signup' : '/login'
      const body = mode === 'signup' || mode === 'login'
        ? {
            ...values,
            termsAccepted: form.get('termsAccepted') === 'on',
            imageAuthorization: form.get('imageAuthorization') === 'on'
          }
        : values
      const result = await api<{user:User}>(path, {method:'POST',body})
      onLogin(result.user)
    } catch(e) { setError(e instanceof Error ? e.message : 'Não foi possível entrar.') }
    finally { setBusy(false) }
  }
  return <main className="auth-page"><section className="auth-card">
    <div className="hero-logo"><img className="hero-brand-image" src="/logo-fundoverde.svg" alt="Ethos Tribo" width="112" height="112" /></div>
    <p className="eyebrow">Um convite para viver o agora</p>
    <h1>{mode === 'signup' ? 'Bem-vindo à Ethos Tribo!' : mode === 'organizer' ? 'Acesso do organizador' : mode === 'invite' ? 'Criar meu acesso' : 'Que bom ter você de volta'}</h1>
    {mode === 'signup' && <p className="subheading">Seu cadastro é feito uma vez só. Depois, é só chegar e aproveitar.</p>}
    {mode === 'invite' && <p className="subheading">Você foi convidado para organizar eventos na Ethos Tribo.</p>}
    {error && <div className="alert alert-error" role="alert">{error}</div>}
    <form onSubmit={submit} className="form-stack">
      {mode === 'signup' && <label>Nome completo<input name="name" autoComplete="name" required minLength={2} maxLength={100} pattern=".*\\s+.*" title="Informe seu nome e sobrenome." /><small className="small-muted">Informe pelo menos seu nome e sobrenome.</small></label>}
      {(mode === 'signup' || mode === 'login') && <label>{mode === 'signup'?'Telefone (WhatsApp)':'Telefone'}<input name="phone" type="tel" inputMode="tel" autoComplete="tel" placeholder="(11) 99999-9999" value={phone} onChange={e=>setPhone(maskPhone(e.target.value))} required /></label>}
      {mode === 'organizer' && <><label>E-mail<input name="email" type="email" autoComplete="username" required /></label><label>Senha<input name="password" type="password" autoComplete="current-password" required /></label></>}
      {(mode === 'signup' || mode === 'login') && <label>Senha<input name="password" type="password" minLength={6} maxLength={72} autoComplete={mode === 'signup'?'new-password':'current-password'} required /><small className="small-muted">Mínimo de 6 caracteres; letras, números e símbolos são aceitos.</small></label>}
      {(mode === 'signup' || mode === 'login') && <div className="consent-group">
        <label className="consent-line"><input type="checkbox" name="termsAccepted" checked={termsAccepted} onChange={event => setTermsAccepted(event.target.checked)} required /><span>Li e aceito os <a href="/termos#termos-de-uso" target="_blank" rel="noreferrer">Termos de uso</a>.</span></label>
        <label className="consent-line"><input type="checkbox" name="imageAuthorization" checked={imageAuthorization} onChange={event => setImageAuthorization(event.target.checked)} required /><span>Autorizo o <a href="/termos#uso-de-imagem" target="_blank" rel="noreferrer">uso da minha imagem nos eventos</a>.</span></label>
      </div>}
      {mode === 'invite' && <><label>E-mail<input name="email" type="email" value={inviteEmail} readOnly required /></label><label>Nome completo<input name="name" autoComplete="name" required minLength={2} maxLength={100} /></label><label>Senha (mínimo 12 caracteres)<input name="password" type="password" minLength={12} autoComplete="new-password" required /></label><label>Confirme sua senha<input name="confirmPassword" type="password" minLength={12} autoComplete="new-password" required /></label></>}
      <button className="button primary full" disabled={busy || ((mode === 'signup' || mode === 'login') && !(termsAccepted && imageAuthorization))}>{busy ? 'Só um instante…' : mode === 'signup' ? 'Criar cadastro' : mode === 'organizer' ? 'Entrar (owner ou admin)' : mode === 'invite' ? 'Criar acesso' : 'Entrar'}</button>
    </form>
    {mode === 'login' && <div className="info-note"><strong>Esqueceu a senha?</strong><br />Fale com um organizador da Ethos Tribo para redefinir o acesso.</div>}
    <div className="auth-links">
      {mode === 'login' && <><button onClick={() => setMode('signup')}>Criar cadastro</button><button onClick={() => setMode('organizer')}>Acesso do organizador</button></>}
      {mode === 'signup' && <button onClick={() => setMode('login')}>Já tenho cadastro</button>}
      {mode === 'organizer' && <button onClick={() => setMode('login')}>Voltar para participantes</button>}
    </div>
    {mode === 'organizer' && <p className="small-muted">Recebeu um convite? Abra o link enviado pelo owner para criar seu acesso.</p>}
  </section></main>
}

function TermsPage() {
  const [terms, setTerms] = useState<TermsVersion | null>(null)
  const [ownerWhatsapp, setOwnerWhatsapp] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    api<{terms:TermsVersion;ownerWhatsapp:string}>('/terms/current')
      .then(result => {
        if (!active) return
        setTerms(result.terms)
        setOwnerWhatsapp(result.ownerWhatsapp)
      })
      .catch(failure => {
        if (active) setError(failure instanceof Error ? failure.message : 'Não foi possível carregar os termos.')
      })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!terms || !location.hash) return
    const section = document.getElementById(decodeURIComponent(location.hash.slice(1)))
    section?.scrollIntoView()
  }, [terms])
  const ownerPhone = ownerWhatsapp.replace(/\D/g, '')
  const acceptedDate = terms
    ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long', timeZone: 'America/Sao_Paulo' }).format(new Date(terms.effective_at))
    : ''

  return <main className="terms-page">
    <a className="back-button" href="/">Voltar para o Ethos Tribo</a>
    <p className="eyebrow">Transparência e privacidade</p>
    <h1>Termos de uso</h1>
    {terms && <p className="terms-version">Versão {terms.version} · vigente desde {acceptedDate}</p>}
    {error && <div className="alert alert-error" role="alert">{error}</div>}
    {!terms && !error && <div className="skeleton-card" aria-label="Carregando termos" />}
    {terms && <>
      <section className="terms-panel" id="termos-de-uso">
        <h2>Termos de uso e dados</h2>
        <p className="terms-copy">{terms.terms_text}</p>
      </section>
      <section className="terms-panel" id="uso-de-imagem">
        <h2>Uso de imagem</h2>
        <p className="terms-copy">{terms.image_terms_text}</p>
      </section>
      <section className="terms-contact">
        <strong>Contato do owner</strong>
        {ownerPhone
          ? <a href={`https://wa.me/${ownerPhone}`} target="_blank" rel="noreferrer">Falar com o owner pelo WhatsApp</a>
          : <p>[a definir pelo owner]</p>}
      </section>
    </>}
    <p className="terms-disclaimer">Este é um texto-base e deve ser revisado por quem responde pelo grupo, idealmente por um profissional jurídico.</p>
  </main>
}

function maskPhone(value:string) {
  const digits=value.replace(/\D/g,'').slice(0,11)
  if(digits.length<3)return digits
  const area=digits.slice(0,2)
  const local=digits.slice(2)
  const split=digits.length>10?5:4
  return `(${area}) ${local.slice(0,split)}${local.length>split?`-${local.slice(split)}`:''}`
}

function EventCard({ event, onOpen, onJoin, onLeave, onEdit, person = false, mine = false, admin = false }: { event: EventItem; onOpen:()=>void; onJoin:()=>void; onLeave?:()=>void; onEdit?:()=>void; person?:boolean; mine?:boolean; admin?:boolean }) {
  const lot = (event.available_count ?? event.seats - event.confirmed_count) <= 0 || Boolean(event.has_waitlist)
  const waitlisted = event.my_situation === 'waitlist'
  const reserved = Boolean(event.my_reservation_expires_at)
  return <article className="event-card">
    <button className="card-open" onClick={onOpen} aria-label={`Ver ${event.name}`}>
      <div className="card-kicker"><span className="tag">{event.type === 'recorrente' ? 'Semanal' : 'Sazonal'}</span><span className="modality">{event.modality}</span></div>
      <h2>{event.name}</h2><p className="event-meta"><Icon name="calendar" /> {formatDate(event.starts_at)} · {timeRange(event)}</p>
      {(event.location || event.location_place_id) && <p className="event-meta"><Icon name="pin" /> {locationLabel(event)}</p>}
      <div className="card-stats"><strong>{event.confirmed_count} de {event.seats} vagas</strong><span className={event.price_cents===0?'free-price':''}>{eventPriceLabel(event)}</span></div>
      {admin && <div className="admin-stats"><span>{event.price_cents===0?`${event.confirmed_count} confirmados`:`${event.paid_count} pagamentos confirmados`}</span>{event.price_cents>0&&<><span>{event.awaiting_payment_count || 0} aguardando aprovação</span><span>{event.reserved_count || 0} reservadas</span><span>{event.offered_count || 0} oferecidas à espera</span></>}<span>{event.available_count ?? Math.max(0,event.seats-event.confirmed_count)} vagas</span><span>{event.waiting_count} na espera</span></div>}
      {reserved && <Badge type="pending">Reserva até {formatDate(event.my_reservation_expires_at!,{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</Badge>}
      {waitlisted && <Badge type="wait">Espera · {event.my_wait_position}º{event.my_waitlist_offered?' · vaga disponível':''}</Badge>}
      {event.my_situation === 'confirmed' && <Badge type={event.price_cents===0||event.my_payment === 'paid' ? 'paid' : 'pending'}>{event.price_cents===0||event.my_payment === 'paid' ? 'Confirmado' : 'Pendente'}</Badge>}
      {person && event.closedForJoin && !mine && !event.my_situation && <p className="closed-label">Inscrições encerradas</p>}
    </button>
    {person && !mine && <div className="card-actions">{reserved ? <button className="button primary full" onClick={onJoin}>Continuar pagamento</button> : event.my_situation ? <button className="button secondary full" onClick={onOpen}>Ver lista</button> : event.closedForJoin ? <button className="button secondary full" disabled>Prazo encerrado</button> : <button className={`button ${lot ? 'secondary' : 'primary'} full`} onClick={onJoin}>{lot ? 'Entrar na lista de espera' : 'Quero participar'}</button>}</div>}
    {mine && <div className="card-actions"><button className="button secondary full" onClick={onOpen}>Ver lista</button>{reserved&&<button className="button primary full" onClick={onJoin}>Continuar pagamento</button>}<button className="text-button" onClick={onLeave}>Desistir</button></div>}
    {admin && <div className="card-actions"><button className="button secondary full" onClick={onOpen}>Gerenciar lista</button><button className="text-button" onClick={onEdit}>Editar</button></div>}
  </article>
}

function Badge({ type, children }: {type:'paid'|'pending'|'wait';children:React.ReactNode}) {
  return <span className={`badge ${type}`}><Icon name={type === 'paid' ? 'check' : 'empty'} />{children}</span>
}
function EmptyState({ title, text, action }: { title:string;text:string;action?:React.ReactNode }) { return <div className="empty-state"><div className="empty-icon"><Icon name="empty" /></div><h2>{title}</h2><p>{text}</p>{action}</div> }

function proofFileKey(file:File) { return `${file.name}\u0000${file.size}\u0000${file.lastModified}` }

async function uploadEventImage(file:File) {
  const upload = await api<{storagePath:string;uploadUrl:string;storageApiKey:string}>('/admin/event-images/upload', {
    method:'POST', body:{contentType:file.type}
  })
  try {
    const response = await fetch(upload.uploadUrl, {
      method:'PUT',
      credentials:'omit',
      headers:{
        apikey:upload.storageApiKey,
        Authorization:`Bearer ${upload.storageApiKey}`,
        'Content-Type':file.type,
        'x-upsert':'false'
      },
      body:file
    })
    if (!response.ok) throw new Error(`O armazenamento recusou a foto (HTTP ${response.status}).`)
  } catch (failure) {
    await api('/admin/event-images/cleanup', {method:'POST',body:{storagePath:upload.storagePath}})
    throw failure
  }
  return upload.storagePath
}

async function cleanupStagedEventImage(storagePath:string) {
  await api('/admin/event-images/cleanup', {method:'POST',body:{storagePath}})
}

function PaymentFlow({event,session,userName,ownerWhatsapp,onSubmit,onClose,onMine}:{
  event:EventItem;session:PaymentSession;userName:string;ownerWhatsapp:string
  onSubmit:(uploadId:string,files:{uploadId:string;fileName:string;contentType:string}[],comment:string)=>Promise<{cleanupWarning:boolean}>
  onClose:()=>void;onMine:()=>void
}) {
  const [files,setFiles]=useState<File[]>([])
  const [extraUploads,setExtraUploads]=useState<PaymentUpload[]>([])
  const [fileUploads,setFileUploads]=useState<Record<string,PaymentUpload>>({})
  const [uploadedKeys,setUploadedKeys]=useState<string[]>([])
  const [comment,setComment]=useState('')
  const [paymentDone,setPaymentDone]=useState(false)
  const [paymentCleanupWarning,setPaymentCleanupWarning]=useState(false)
  const [sending,setSending]=useState(false)
  const [uploadProgress,setUploadProgress]=useState('')
  const [error,setError]=useState('')
  const [remaining,setRemaining]=useState(Math.max(0,Math.ceil((new Date(session.expiresAt).getTime()-Date.now())/1000)))
  const fileInputRef=useRef<HTMLInputElement>(null)
  const previews=useMemo(()=>files.map(file=>({file,url:URL.createObjectURL(file)})),[files])
  useEffect(()=>{
    return ()=>previews.forEach(preview=>URL.revokeObjectURL(preview.url))
  },[previews])
  useEffect(()=>{
    const timer=window.setInterval(()=>setRemaining(Math.max(0,Math.ceil((new Date(session.expiresAt).getTime()-Date.now())/1000))),1000)
    return ()=>window.clearInterval(timer)
  },[session.expiresAt])
  function addFiles(selected:FileList|null) {
    if(!selected)return
    const next=[...files]
    let message=''
    for(const candidate of Array.from(selected)){
      if(!paymentProofMime(candidate)){message=`${candidate.name}: escolha um arquivo JPG, PNG, WEBP ou PDF.`;continue}
      if(candidate.size<1||candidate.size>MAX_PAYMENT_PROOF_BYTES){message=`${candidate.name}: cada comprovante deve ter até 10 MB.`;continue}
      if(next.some(existing=>existing.name===candidate.name&&existing.size===candidate.size&&existing.lastModified===candidate.lastModified))continue
      if(next.length>=MAX_PAYMENT_PROOF_FILES){message='Você pode anexar até 3 comprovantes por envio.';continue}
      next.push(candidate)
    }
    if(next.reduce((total,file)=>total+file.size,0)>MAX_PAYMENT_PROOF_TOTAL_BYTES){
      message='O tamanho total dos comprovantes não pode ultrapassar 30 MB.'
    }else{
      setFiles(next)
    }
    setError(message)
    if(fileInputRef.current)fileInputRef.current.value=''
  }
  const copy=async(value:string,label:string)=>{
    try {await navigator.clipboard.writeText(value);setError('');window.alert(`${label} copiado.`)}
    catch {setError('Não foi possível copiar. Selecione e copie o conteúdo manualmente.')}
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();setError('')
    if(!files.length){setError('Anexe pelo menos um comprovante antes de continuar.');return}
    const fileMetadata=files.map(file=>({file,contentType:paymentProofMime(file)}))
    if(fileMetadata.some(entry=>!entry.contentType)){setError('Escolha arquivos JPG, PNG, WEBP ou PDF.');return}
    if(fileMetadata.some(entry=>entry.file.size<1||entry.file.size>MAX_PAYMENT_PROOF_BYTES)){setError('Cada comprovante deve ter até 10 MB.');return}
    if(files.length>MAX_PAYMENT_PROOF_FILES){setError('Você pode anexar até 3 comprovantes por envio.');return}
    if(remaining<=0){setError(session.existingRegistration?'O prazo do link de envio expirou. Reabra o envio para tentar novamente.':'A reserva expirou. Volte ao evento para tentar novamente.');return}
    setSending(true)
    try {
      setUploadProgress('Preparando os comprovantes…')
      const selectedKeys=fileMetadata.map(({file})=>proofFileKey(file))
      const assignments={...fileUploads}
      const alreadyUploaded=new Set(uploadedKeys)
      const available=[session.upload,...extraUploads]
      const reserved=new Set(Object.entries(assignments)
        .filter(([key])=>selectedKeys.includes(key)||alreadyUploaded.has(key))
        .map(([,upload])=>upload.uploadId))
      let free=available.filter(upload=>!reserved.has(upload.uploadId))
      let missing=selectedKeys.filter(key=>!assignments[key]).length
      if(missing>free.length){
        const createCount=missing-free.length
        if(available.length+createCount>MAX_PAYMENT_PROOF_FILES){
          throw new Error('Para alterar os arquivos após uma falha, volte ao evento e reabra o envio.')
        }
        const additional=await api<{uploads:PaymentUpload[]}>(`/payment-uploads/${encodeURIComponent(session.upload.uploadId)}/additional`,{
          method:'POST',body:{count:createCount}
        })
        setExtraUploads(current=>[...current,...additional.uploads])
        available.push(...additional.uploads)
        free=available.filter(upload=>!reserved.has(upload.uploadId))
      }
      for(const key of selectedKeys){
        if(!assignments[key]){
          const next=free.shift()
          if(!next)throw new Error('Não foi possível preparar o envio. Reabra o pagamento e tente novamente.')
          assignments[key]=next
        }
      }
      setFileUploads(assignments)
      const submittedFiles:{uploadId:string;fileName:string;contentType:string}[]=[]
      for(let index=0;index<fileMetadata.length;index++){
        const {file,contentType}=fileMetadata[index]
        const fileKey=selectedKeys[index]
        setUploadProgress(`Enviando comprovante ${index+1} de ${fileMetadata.length}…`)
        const upload=assignments[fileKey]
        if(!alreadyUploaded.has(fileKey)){
          const response=await fetch(upload.uploadUrl,{
            method:'PUT',
            credentials:'omit',
            headers:{
              apikey:upload.storageApiKey,
              Authorization:`Bearer ${upload.storageApiKey}`,
              'Content-Type':contentType,
              'x-upsert':'true'
            },
            body:file
          })
          if(!response.ok)throw new Error(`${file.name}: o armazenamento recusou o arquivo (HTTP ${response.status}).`)
          alreadyUploaded.add(fileKey)
          setUploadedKeys([...alreadyUploaded])
        }
        submittedFiles.push({uploadId:upload.uploadId,fileName:file.name,contentType})
      }
      setUploadProgress('Salvando comprovantes…')
      const submitted=await onSubmit(session.upload.uploadId,submittedFiles,comment)
      setPaymentDone(true)
      setPaymentCleanupWarning(submitted.cleanupWarning)
    } catch(failure) {
      setError(failure instanceof Error?failure.message:'Não foi possível enviar o comprovante.')
    } finally {setSending(false);setUploadProgress('')}
  }
  const whatsAppMessage=`Olá! Enviei o comprovante do pagamento de ${event.name} (${formatDate(event.starts_at)}), em nome de ${userName}.`
  return <main className="page payment-page">
    <button className="back-button" onClick={onClose}><Icon name="back"/> Voltar ao evento</button>
    <section className="payment-panel">
      <p className="eyebrow">{session.resubmission?'Reenvio de comprovante':session.existingRegistration?'Envio de comprovante':'Inscrição com pagamento antecipado'}</p>
      <h1>{event.name}</h1>
      <p className="subheading">{formatDate(event.starts_at)} · {timeRange(event)}</p>
      <div className="payment-value"><span>Valor do evento</span><strong>{money(event.price_cents)}</strong></div>
      {!paymentDone&&<p className={`reservation-clock ${remaining===0?'expired':''}`}>{remaining>0?`${session.existingRegistration?'Link de envio válido por':'Vaga reservada por mais'} ${Math.floor(remaining/60)}:${String(remaining%60).padStart(2,'0')}`:session.existingRegistration?'O link de envio expirou. Reabra o envio.':'A reserva expirou. Volte ao evento para reservar novamente.'}</p>}
      <div className="pix-payment-card">
        <div><span className="eyebrow">Chave Pix do evento</span><p className="pix-key">{session.pixKey}</p></div>
        <button type="button" className="button secondary small" onClick={()=>void copy(session.pixKey,'Chave Pix')}>Copiar chave Pix</button>
      </div>
      <div className="info-note">Copiar a chave Pix não confirma o pagamento. O organizador fará a aprovação manual após analisar o comprovante.</div>
      {paymentDone ? <div className="payment-success">
        <strong>Comprovante enviado. Sua inscrição aguarda aprovação.</strong>
        {paymentCleanupWarning&&<p>O comprovante foi recebido, mas a limpeza de uma versão anterior está pendente. Avise o organizador.</p>}
        {ownerWhatsapp&&<a className="button secondary full" href={`https://wa.me/${ownerWhatsapp}?text=${encodeURIComponent(whatsAppMessage)}`} target="_blank" rel="noreferrer">Avisar no WhatsApp</a>}
        {!ownerWhatsapp&&<p className="small-muted">O WhatsApp do owner ainda não está configurado.</p>}
        <button className="button primary full" onClick={onMine}>Ir para Meus eventos</button>
      </div>:<form className="form-stack proof-form" onSubmit={submit}>
        <label>Comentário opcional<textarea value={comment} onChange={e=>setComment(e.target.value)} maxLength={500} rows={3} placeholder="Ex.: paguei também pela Fulana" /></label>
        <label>Comprovantes (JPG, PNG, WEBP ou PDF; até 3 arquivos, 10 MB cada)<input ref={fileInputRef} type="file" multiple accept=".jpg,.jpeg,.png,.webp,.pdf,image/jpeg,image/png,image/webp,application/pdf" onChange={e=>addFiles(e.currentTarget.files)} /></label>
        <p className="small-muted">Você pode anexar até 3 arquivos (30 MB no total). Arquivos escolhidos: {files.length} de {MAX_PAYMENT_PROOF_FILES}.</p>
        {previews.length>0&&<div className="proof-preview-list">{previews.map(({file, url},index)=><div className="proof-preview" key={`${file.name}-${file.lastModified}-${index}`}>
          {paymentProofMime(file)==='application/pdf'?<div className="proof-pdf-label">Documento PDF</div>:<img src={url} alt={`Prévia de ${file.name}`}/>}
          <div><strong>{file.name}</strong><span>{(file.size/1024/1024).toFixed(2)} MB</span><button type="button" className="text-button danger-text" onClick={()=>setFiles(current=>current.filter((_,fileIndex)=>fileIndex!==index))}>Remover</button></div>
        </div>)}</div>}
        {error&&<div className="alert alert-error" role="alert">{error}</div>}
        {uploadProgress&&<p className="small-muted" role="status">{uploadProgress}</p>}
        <button className="button primary full" disabled={sending||remaining<=0||files.length===0}>{sending?'Enviando…':'Enviar comprovante e entrar na lista'}</button>
      </form>}
    </section>
  </main>
}

function EventDetail({detail,user,canExportReport,exportingReport,onExportReport,onJoin,onAcceptOffer,onLeave,onPayment,onRemove,onReserveWaitlist,onCancelReservation,onMoveWaitlist,onProofView,onProofDecision,onProofRemove,onClose}:{
  detail:OccurrenceDetail;user:User;canExportReport:boolean;exportingReport:boolean;onExportReport:()=>void;onJoin:()=>void;onAcceptOffer:()=>void;onLeave:()=>void
  onPayment:(r:Registration,p:boolean)=>void;onRemove:(r:Registration)=>void
  onReserveWaitlist:(r:Registration)=>void;onCancelReservation:(r:PaymentReservationRow)=>void;onMoveWaitlist:(r:Registration)=>void
  onProofView:(r:Registration)=>void;onProofDecision:(r:Registration,approved:boolean,reason?:string)=>void
  onProofRemove:(r:Registration)=>void;onClose:()=>void
}) {
  const {occurrence:event,registrations}=detail
  const participant=user.kind==='person'
  const reservedRegistrationIds=new Set([
    ...detail.reservations.map(r=>r.registration_id),
    detail.my_reservation?.registration_id
  ].filter((id):id is string=>Boolean(id)))
  const people=registrations.filter(r=>r.situation==='confirmed'&&!reservedRegistrationIds.has(r.id))
  const wait=registrations.filter(r=>r.situation==='waitlist')
  const own=registrations.find(r=>r.person_id===user.id)
  const paid=people.filter(r=>r.payment==='paid').length
  const isFree=event.price_cents===0
  const lot=(event.available_count??event.seats-people.length)<=0||Boolean(event.has_waitlist)
  const cutoffTime=new Date(new Date(event.starts_at).getTime()-event.cutoff_hours*3600000).toISOString()
  const canChange=!detail.closedForJoin
  const statusLabel=(status?:string)=>status==='pending'?'Aguardando aprovação':status==='approved'?'Aprovado':status==='rejected'?'Recusado':status==='expired'?'Expirado':status||''
  return <div className="detail-view">
    <div className="detail-hero"><span className="tag">{event.type==='recorrente'?'Semanal':'Sazonal'}</span><h1>{event.name}</h1><p className="subheading">{event.modality}</p></div>
    {event.image_url&&<img className="event-detail-photo" src={event.image_url} alt={`Foto do local do evento ${event.name}`} loading="lazy" />}
    {user.kind==='organizer'&&<div className="detail-report-action"><ReportButton disabled={!canExportReport} loading={exportingReport} onClick={onExportReport} /></div>}
    <div className="detail-facts"><div><Icon name="calendar" /><span>{formatDate(event.starts_at)}<br/><strong>{timeRange(event)}</strong></span></div><div><Icon name="pin" /><span>{locationLabel(event)}{mapsSearchUrl(event)&&<a className="map-link" href={mapsSearchUrl(event)} target="_blank" rel="noreferrer">Abrir no Google Maps</a>}</span></div></div>
    {event.notes&&<section className="event-notes"><strong>Observações do organizador</strong><p>{event.notes}</p></section>}
    {isFree
      ? <section className="pix-card free-event-price"><div><span className="eyebrow">Contribuição</span><strong>Evento gratuito</strong><span>Não é necessário fazer pagamento.</span></div></section>
      : <section className="pix-card"><div><span className="eyebrow">Contribuição</span><strong>{money(event.price_cents)}</strong></div><div><span className="eyebrow">Chave Pix</span><span className="pix-key">{event.pix_key||'Chave a informar pelo organizador'}</span></div>{event.pix_key&&<button className="copy-button" onClick={()=>void navigator.clipboard.writeText(event.pix_key).then(()=>alert('Chave Pix copiada.'))} aria-label="Copiar chave Pix"><Icon name="copy" /></button>}</section>}
    <div className="list-summary"><div><strong>Inscritos {people.length} de {event.seats}</strong><span>{isFree?`${people.length} confirmados`:`${paid} pagamentos confirmados · ${event.awaiting_payment_count||0} aguardando aprovação · ${event.reserved_count||0} reservadas · ${event.offered_count||0} oferecidas à espera`} · {event.available_count??Math.max(0,event.seats-people.length)} vagas disponíveis</span></div>{own&&<Badge type={own.situation==='waitlist'?'wait':isFree||own.payment==='paid'?'paid':'pending'}>{own.situation==='waitlist'?`Espera · ${own.wait_position}º`:isFree||own.payment==='paid'?'Confirmado':'Pendente'}</Badge>}</div>
    {participant&&detail.my_reservation&&<div className="proof-status pending"><strong>Sua vaga está reservada até {formatDate(detail.my_reservation.expires_at,{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}.</strong><p>Conclua o pagamento e envie o comprovante dentro desse prazo.</p></div>}
    {participant&&own?.situation==='waitlist'&&<div className="info-note">
      {own.waitlist_offered_at
        ? <><strong>Uma vaga está disponível para você.</strong><br/>Aceite para iniciar a reserva e seguir para o pagamento. O prazo configurado começa após aceitar.</>
        : own.waitlist_snoozed_at
          ? <><strong>O prazo da sua reserva anterior terminou.</strong><br/>Para voltar à fila, desista desta posição e entre novamente; você será colocado no final.</>
          : <><strong>Você está na posição {own.wait_position} da lista de espera.</strong><br/>Aguarde a liberação da vaga; a ação de pagamento será habilitada quando chegar sua vez.</>}
    </div>}
    {participant&&own?.payment_proof_status&&<div className={`proof-status ${own.payment_proof_status}`}><strong>Comprovante: {statusLabel(own.payment_proof_status)}</strong>{own.payment_proof_refusal_reason&&<p>Motivo da recusa: {own.payment_proof_refusal_reason}</p>}{own.payment_proof_resubmit_until&&<p>Prazo para reenviar: {formatDate(own.payment_proof_resubmit_until,{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</p>}</div>}
    <section className="roster-section"><h2>Lista de inscritos</h2>    {people.length ? <ol className="roster">{people.map((r,index)=><li className={`registration-row${r.person_id===user.id?' is-you':''}`} key={r.id}>
      <span className="rank">{index+1}</span><span className="roster-name">{eventDisplayName(r.name)}{r.person_id===user.id?' (você)':''}{!participant&&r.phone&&<small>{r.phone}</small>}</span>
      {participant?<Badge type={isFree||r.payment==='paid'?'paid':'pending'}>{isFree||r.payment==='paid'?'Confirmado':'Pendente'}</Badge>:<Badge type={isFree||r.payment==='paid'?'paid':'pending'}>{isFree||r.payment==='paid'?'Confirmado':r.payment_proof_status==='pending'?'Aguardando aprovação':'Pendente'}</Badge>}
      {!participant&&r.payment_proof_comment&&<p className="payment-comment"><strong>Comentário:</strong> {r.payment_proof_comment}</p>}
      {!participant&&r.payment_proof_duplicate_hash&&<p className="duplicate-proof-warning">Atenção: arquivo igual a outro comprovante. Verifique manualmente.</p>}
      {!participant&&r.payment_proof_status&&r.payment_proof_status!=='removed'&&<div className="row-actions proof-actions">
        <button className="button secondary small" onClick={()=>onProofView(r)}>Ver comprovante{(r.payment_proof_file_count||1)>1?`s (${r.payment_proof_file_count})`:''}</button>
        {r.payment_proof_status==='pending'?<>
          <button className="button primary small" onClick={()=>onProofDecision(r,true)}>Aprovar</button>
          <button className="button danger small" onClick={()=>onProofDecision(r,false)}>Recusar</button>
        </>:<button className="text-button danger-text" onClick={()=>onProofRemove(r)}>Remover comprovante</button>}
      </div>}
      {!participant&&<div className="row-actions">
        {!isFree&&r.payment_proof_status!=='pending'&&(r.payment==='paid'?<button className="button paid-action small" onClick={()=>{if(confirm('Desfazer a confirmação deste pagamento?'))onPayment(r,false)}}>✓ Confirmado · desfazer</button>:<button className="button secondary small" onClick={()=>onPayment(r,true)}>Confirmar pagamento</button>)}
        <button className="text-button danger-text" onClick={()=>onRemove(r)}>Remover inscrito</button>
      </div>}
    </li>)}</ol>:<p className="small-muted">Ainda não há inscritos.</p>}</section>
    {!participant&&detail.reservations.length>0&&<section className="roster-section"><h2>Vagas reservadas <span className="tag">{detail.reservations.length}</span></h2><ol className="roster">{detail.reservations.map(reservation=><li key={reservation.id}><span className="roster-name">{eventDisplayName(reservation.name)}<small>Reservada; prazo até {formatDate(reservation.expires_at,{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})}</small></span><Badge type="pending">Aguardando pagamento</Badge><button className="button danger small" onClick={()=>onCancelReservation(reservation)}>Cancelar reserva</button></li>)}</ol></section>}
    <section className="roster-section waiting-section"><h2>Lista de espera <span className="tag">{wait.length}</span></h2>{wait.length?<ol className="roster">{wait.map(r=><li key={r.id}><span className="rank">{r.wait_position}</span><span className="roster-name">{eventDisplayName(r.name)}{r.person_id===user.id?' (você)':''}{!participant&&r.phone&&<small>{r.phone}</small>}</span><Badge type="wait">{r.waitlist_snoozed_at&&r.person_id===user.id?'Prazo expirou':r.waitlist_offered_at?'Vaga oferecida':`${r.wait_position}º da espera`}</Badge>{!participant&&<><button className="button secondary small" onClick={()=>onMoveWaitlist(r)}>Alterar posição</button>{event.price_cents>0&&<button className="button secondary small" onClick={()=>onReserveWaitlist(r)}>Iniciar reserva</button>}<button className="text-button danger-text" onClick={()=>onRemove(r)}>Remover</button></>}</li>)}</ol>:<p className="small-muted">Ainda não há pessoas na espera.</p>}</section>
    <div className="info-note"><strong>Inscrições e desistências até {event.cutoff_hours}h antes do início ({formatDate(cutoffTime,{weekday:'short',hour:'2-digit',minute:'2-digit'})}).</strong><br/>{isFree?'Este evento é gratuito; sua inscrição fica confirmada ao entrar na lista.':'Fez o Pix? O organizador confirma seu pagamento e o status muda para Confirmado.'}</div>
    {participant && <div className="sticky-action">{own?.situation==='waitlist'&&own.waitlist_offered_at ? <button className="button primary full" disabled={!canChange} onClick={onAcceptOffer}>Aceitar vaga e ir para pagamento</button> : detail.my_reservation ? <button className="button primary full" onClick={onAcceptOffer}>Continuar pagamento · até {formatDate(detail.my_reservation.expires_at,{hour:'2-digit',minute:'2-digit'})}</button> : own ? own.payment==='paid'&&own.situation==='confirmed' ? <button className="button secondary full" onClick={onLeave}>Falar com o organizador para desistir</button> : <button className="button secondary full" disabled={!canChange} onClick={onLeave}>{canChange?'Desistir da vaga':'Prazo encerrado'}</button> : <button className="button primary full" disabled={!canChange} onClick={onJoin}>{!canChange?'Inscrições encerradas':lot?'Entrar na lista de espera':'Entrar na lista'}</button>}{!canChange&&<><small>As inscrições e desistências fecharam. Fale com um organizador se precisar de ajuda.</small>{detail.ownerWhatsapp&&<a className="text-button underlined" href={`https://wa.me/${detail.ownerWhatsapp}`} target="_blank" rel="noreferrer">Falar com um organizador no WhatsApp</a>}</>}</div>}
    {!participant&&<div className="info-note">Só o organizador altera o status de pagamento. O telefone aparece apenas aqui.</div>}
    {user.kind==='organizer'&&<button className="button danger full" onClick={()=>{const creator=event.created_by_name?`\nCriado por ${event.created_by_name}.`:'';if(confirm(`Encerrar “${event.name}”?${creator}\nAs próximas ocorrências não serão abertas.`))void onClose()}}>Encerrar evento</button>}
  </div>
}

function ModalityChips({modalities,selected,onSelect,label}:{modalities:Pick<Modality,'id'|'name'>[];selected:string;onSelect:(id:string)=>void;label:string}) {
  return <div className="chips" aria-label={label}>
    <button className={`chip ${selected==='all'?'active':''}`} onClick={()=>onSelect('all')}>Todos</button>
    {modalities.map(modality=><button key={modality.id} className={`chip ${selected===modality.id?'active':''}`} onClick={()=>onSelect(modality.id)}>{modality.name}</button>)}
  </div>
}

function ReportButton({disabled,loading,onClick}:{disabled:boolean;loading:boolean;onClick:()=>void}) {
  const tooltip = disabled ? 'Sem eventos para exportar' : undefined
  return <span className="report-button-wrapper" title={tooltip}>
    <button type="button" className="button secondary small report-button" disabled={disabled||loading} onClick={onClick} title={tooltip}>
      {loading?'Gerando…':'Baixar Excel'}
    </button>
  </span>
}

function ModalityManager({modalities,reportableCounts,exportingModalityId,onExport,isOwner,onPreview,onCreate,onUse,onRename,onToggle,onMerge,onDelete}:{modalities:Modality[];reportableCounts:Record<string,number>;exportingModalityId:string;onExport:(id:string)=>Promise<void>;isOwner:boolean;onPreview:(name:string)=>Promise<ModalityPreview>;onCreate:(name:string)=>Promise<{modality:Modality;created:boolean}>;onUse:(modality:Modality)=>Promise<Modality>;onRename:(id:string,name:string)=>Promise<boolean>;onToggle:(id:string,archived:boolean)=>Promise<boolean>;onMerge:(id:string,targetId:string)=>Promise<boolean>;onDelete:(id:string)=>Promise<boolean>}) {
  const [renamingId,setRenamingId]=useState('')
  const [name,setName]=useState('')
  const [targets,setTargets]=useState<Record<string,string>>({})
  const [creating,setCreating]=useState(false)
  const [newName,setNewName]=useState('')
  const [preview,setPreview]=useState<ModalityPreview|null>(null)
  const [error,setError]=useState('')
  const [saving,setSaving]=useState(false)
  const activeModalities=modalities.filter(modality=>!modality.archived_at)
  const archivedModalities=modalities.filter(modality=>Boolean(modality.archived_at))

  async function checkNewModality(event:FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setSaving(true)
    try { setPreview(await onPreview(newName)) }
    catch(failure) { setError(failure instanceof Error?failure.message:'Não foi possível verificar o nome da modalidade.') }
    finally { setSaving(false) }
  }

  async function useExisting(modality:Modality) {
    setSaving(true)
    setError('')
    try {
      await onUse(modality)
      setCreating(false)
      setPreview(null)
      setNewName('')
    } catch(failure) {
      setError(failure instanceof Error?failure.message:'Não foi possível usar esta modalidade.')
    } finally { setSaving(false) }
  }

  async function confirmCreate() {
    if(!preview)return
    setSaving(true)
    setError('')
    try {
      const result=await onCreate(preview.normalized.name)
      if(result.modality.archived_at) await onUse(result.modality)
      setCreating(false)
      setPreview(null)
      setNewName('')
    } catch(failure) {
      setError(failure instanceof Error?failure.message:'Não foi possível criar a modalidade.')
    } finally { setSaving(false) }
  }

  function renderModalities(items:Modality[]) {
    return items.map(modality=><article className="modality-management-card" key={modality.id}>
      <div className="modality-management-heading">
        <div><h2>{modality.name}</h2><p>{modality.event_count||0} {(modality.event_count||0)===1?'evento vinculado':'eventos vinculados'} · {modality.archived_at?'Arquivada':'Ativa'}</p>{!modality.event_count&&modality.created_at&&Date.now()-new Date(modality.created_at).getTime()>=3*86400000&&<span className="tag unused-modality">Sem uso há {Math.floor((Date.now()-new Date(modality.created_at).getTime())/86400000)} dias</span>}</div>
        <span className="tag">{modality.slug}</span>
      </div>
      {renamingId===modality.id
        ? <form className="modality-rename-form" onSubmit={async event=>{event.preventDefault();if(await onRename(modality.id,name))setRenamingId('')}}><label>Novo nome<input value={name} onChange={event=>setName(event.target.value)} minLength={2} maxLength={80} required /></label><div className="button-row"><button className="button primary small">Salvar nome</button><button type="button" className="button secondary small" onClick={()=>setRenamingId('')}>Cancelar</button></div></form>
        : <div className="modality-actions">
          <button className="button secondary small" onClick={()=>{setRenamingId(modality.id);setName(modality.name)}}>Renomear</button>
          <ReportButton disabled={!reportableCounts[modality.id]} loading={exportingModalityId===`modality:${modality.id}`} onClick={()=>void onExport(modality.id)} />
          <button className="button secondary small" onClick={()=>void onToggle(modality.id,!modality.archived_at)}>{modality.archived_at?'Reativar':'Arquivar'}</button>
          {isOwner&&Boolean(modality.event_count)&&<div className="modality-merge"><label>Mesclar em<select value={targets[modality.id]||''} onChange={event=>setTargets(current=>({...current,[modality.id]:event.target.value}))}><option value="">Escolher destino ativo</option>{modalities.filter(target=>target.id!==modality.id&&!target.archived_at).map(target=><option key={target.id} value={target.id}>{target.name}</option>)}</select></label><button className="button secondary small" disabled={!targets[modality.id]} onClick={()=>{const target=modalities.find(item=>item.id===targets[modality.id]);if(target&&confirm(`Mesclar “${modality.name}” em “${target.name}” moverá ${modality.event_count} ${(modality.event_count||0)===1?'evento':'eventos'}. A origem será arquivada. Continuar?`))void onMerge(modality.id,target.id).then(ok=>{if(ok)setTargets(current=>({...current,[modality.id]:''}))})}}>Mesclar</button></div>}
          {isOwner&&!modality.event_count&&<button className="button danger small" onClick={()=>{if(confirm(`Excluir a modalidade sem eventos “${modality.name}”?`))void onDelete(modality.id)}}>Excluir</button>}
        </div>}
    </article>)
  }

  return <div className="modality-manager">
    <div className="admin-heading modality-manager-heading"><div><p className="subheading">Crie e organize as modalidades disponíveis para eventos.</p></div><button className="button primary" onClick={()=>{setCreating(true);setPreview(null);setError('')}}><Icon name="plus" /> Nova modalidade</button></div>
    {creating&&<section className="modality-create-panel">
      <form className="form-stack" onSubmit={checkNewModality}>
        <div className="modality-panel-heading"><h2>Nova modalidade</h2><button type="button" className="text-button" onClick={()=>{setCreating(false);setPreview(null);setError('')}}>Cancelar</button></div>
        <label>Nome<input value={newName} onChange={event=>{setNewName(event.target.value);setPreview(null)}} placeholder="Ex.: Vôlei de areia" minLength={2} maxLength={80} pattern="[A-Za-zÀ-ÿ0-9 -]+" title="Use letras, números, espaços ou hífens." required /></label>
        {preview&&<div className="modality-confirmation"><strong>Pré-visualização</strong><p>Nome: <b>{preview.normalized.name}</b></p><p>Slug: <code>{preview.normalized.slug}</code></p>
          {preview.exact&&<><p>Já existe uma modalidade parecida: <b>{preview.exact.name}</b>{preview.exact.archived_at?' (arquivada)':''}.</p><button type="button" className="button secondary full" disabled={saving} onClick={()=>void useExisting(preview.exact!)}>{preview.exact.archived_at?'Reativar':'Usar'} existente</button></>}
          {!preview.exact&&preview.similar.length>0&&<div><p>Encontramos modalidades com nome muito semelhante:</p>{preview.similar.map(item=><button type="button" className="button secondary small" key={item.id} disabled={saving} onClick={()=>void useExisting(item)}>{item.archived_at?'Reativar':'Usar'} “{item.name}”</button>)}</div>}
          {!preview.exact&&<button type="button" className="button primary full" disabled={saving} onClick={()=>void confirmCreate()}>{saving?'Salvando…':`Confirmar e criar “${preview.normalized.name}”`}</button>}
        </div>}
        {error&&<div className="alert alert-error" role="alert">{error}</div>}
        {!preview&&<button className="button secondary full" disabled={saving}>{saving?'Verificando…':'Pré-visualizar nome'}</button>}
      </form>
    </section>}
    <section className="modality-section"><h2>Ativas</h2><div className="modality-management-list">{activeModalities.length?renderModalities(activeModalities):<p className="small-muted">Não há modalidades ativas.</p>}</div></section>
    <section className="modality-section"><h2>Arquivadas</h2><div className="modality-management-list">{archivedModalities.length?renderModalities(archivedModalities):<p className="small-muted">Não há modalidades arquivadas.</p>}</div></section>
  </div>
}

function EventForm({onSubmit,onManageModalities,modalities,initial,preferredModalityId,paymentDefaults}:{onSubmit:(data:Record<string,unknown>)=>Promise<void>;onManageModalities:()=>void;modalities:Modality[];initial?:EventItem;preferredModalityId:string;paymentDefaults:PaymentDefaults}) {
  const [type,setType]=useState<'recorrente'|'sazonal'>(initial?.type||'recorrente')
  const [start,setStart]=useState(initial?.start_time?.slice(0,5)||'16:00')
  const [end,setEnd]=useState(initial?.end_time?.slice(0,5)||'18:00')
  const [modalityId,setModalityId]=useState(initial?.modality_id||'')
  const [formError,setFormError]=useState('')
  const [imageError,setImageError]=useState('')
  const [imageFile,setImageFile]=useState<File|null>(null)
  const [removeImage,setRemoveImage]=useState(false)
  const [saving,setSaving]=useState(false)
  const imageInputRef=useRef<HTMLInputElement>(null)
  const imagePreview=useMemo(()=>imageFile?URL.createObjectURL(imageFile):null,[imageFile])
  useEffect(()=>()=>{if(imagePreview)URL.revokeObjectURL(imagePreview)},[imagePreview])
  const mins=(time:string)=>{const [h,m]=time.split(':').map(Number);return h*60+m}
  const length=end&&start?((mins(end)-mins(start)+1440)%1440):0
  const activeModalities=modalities.filter(modality=>!modality.archived_at)
  const availableModalities=modalities.filter(modality=>!modality.archived_at||modality.id===initial?.modality_id)
  const selectedModality=modalityId||preferredModalityId||initial?.modality_id||activeModalities[0]?.id||''
  useEffect(()=>{if(preferredModalityId)setModalityId(preferredModalityId)},[preferredModalityId])
  function chooseImage(file:File|null) {
    setImageError('')
    if(!file)return
    if(!['image/jpeg','image/png','image/webp'].includes(file.type)){
      setImageError('Escolha uma foto JPG, PNG ou WEBP.')
      setImageFile(null)
      setRemoveImage(false)
      if(imageInputRef.current)imageInputRef.current.value=''
      return
    }
    if(file.size<1||file.size>MAX_EVENT_IMAGE_BYTES){
      setImageError('A foto deve ter até 5 MB.')
      setImageFile(null)
      setRemoveImage(false)
      if(imageInputRef.current)imageInputRef.current.value=''
      return
    }
    setImageFile(file)
    setRemoveImage(false)
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();setSaving(true);setFormError('')
    const form=new FormData(e.currentTarget);const values=Object.fromEntries(form.entries())
    if(imageError){setFormError(imageError);setSaving(false);return}
    if(!length){setFormError('Informe um horário de término válido.');setSaving(false);return}
    if(!activeModalities.length&&!initial?.modality_id){setFormError('Cadastre uma modalidade antes de criar o evento.');setSaving(false);return}
    try {
      await onSubmit({
        ...values,
        modality_id:selectedModality,
        type,
        price:Number(values.price||0),
        seats:Number(values.seats),
        cutoffHours:Number(values.cutoffHours),
        weekday:Number(values.weekday),
        paymentReservationMinutes:Number(values.paymentReservationMinutes),
        proofRetentionDays:Number(values.proofRetentionDays),
        proofResubmitHours:Number(values.proofResubmitHours),
        imagePath:removeImage?'':initial?.image_path||'',
        ...(imageFile?{imageFile}:{})
      })
    } catch(error) {
      setFormError(error instanceof Error?error.message:'Não foi possível salvar o evento.')
    } finally {setSaving(false)}
  }
  const displayedImage=imagePreview||(removeImage?'':initial?.image_url||'')
  return <section className="form-panel">
    <p className="eyebrow">{initial?'Ajustar encontro':'Novo encontro'}</p>
    <h1>{initial?'Editar evento':'Criar evento'}</h1>
    <p className="subheading">Monte a lista e compartilhe com a comunidade.</p>
    <form className="form-stack" onSubmit={submit}>
      <label>Nome do evento<input name="name" placeholder="Ex.: Vôlei de quadra" defaultValue={initial?.name||''} required minLength={2} /></label>
      <label>Modalidade<select name="modality_id" value={selectedModality} onChange={event=>setModalityId(event.target.value)} disabled={!activeModalities.length&&!initial?.modality_id} required><option value="">{activeModalities.length?'Selecione uma modalidade':'Nenhuma modalidade cadastrada'}</option>{availableModalities.map(modality=><option key={modality.id} value={modality.id}>{modality.name}{modality.archived_at?' (arquivada)':''}</option>)}</select></label>
      <button type="button" className="text-button underlined manage-modalities-link" onClick={onManageModalities}>{activeModalities.length?'Gerenciar modalidades':'Cadastrar modalidade'}</button>
      {formError&&<div className="alert alert-error" role="alert">{formError}</div>}
      <fieldset className="segmented"><legend>Tipo de evento</legend><button type="button" disabled={Boolean(initial)} className={type==='recorrente'?'selected':''} onClick={()=>setType('recorrente')}>Recorrente</button><button type="button" disabled={Boolean(initial)} className={type==='sazonal'?'selected':''} onClick={()=>setType('sazonal')}>Sazonal</button></fieldset>
      {type==='recorrente'
        ? <label>Dia da semana<select name="weekday" defaultValue={String(initial?.weekday ?? 6)}><option value="0">Domingo</option><option value="1">Segunda-feira</option><option value="2">Terça-feira</option><option value="3">Quarta-feira</option><option value="4">Quinta-feira</option><option value="5">Sexta-feira</option><option value="6">Sábado</option></select></label>
        : <label>Data<input name="date" type="date" defaultValue={initial?localDateInput(initial.starts_at):undefined} min={new Date().toISOString().slice(0,10)} required /></label>}
      <div className="two-fields"><label>Início<input name="startTime" type="time" value={start} onChange={event=>setStart(event.target.value)} required /></label><label>Fim<input name="endTime" type="time" value={end} onChange={event=>setEnd(event.target.value)} required /></label></div>
      <p className="duration-line"><Icon name="clock"/> Duração: {Math.floor(length/60)?`${Math.floor(length/60)}h`:''}{length%60?`${length%60}`:''}{length<60?'min':''}</p>
      <div className="two-fields"><label>Vagas<input name="seats" type="number" min="1" max="1000" defaultValue={initial?.seats||16} required /></label><label>Valor (R$)<input name="price" type="number" min="0" step="0.01" defaultValue={initial?(initial.price_cents/100).toFixed(2):'0'} required /></label></div>
      <label>Chave Pix<input name="pixKey" placeholder="Chave Pix" defaultValue={initial?.pix_key||paymentDefaults.defaultPix} /></label>
      <GoogleLocationField initial={initial} />
      <label>Observações para os participantes<textarea name="notes" maxLength={MAX_EVENT_NOTES_LENGTH} rows={4} defaultValue={initial?.notes||''} placeholder="Ex.: levar garrafa de água; encontrar na entrada lateral." /></label>
      <label>Foto do local (opcional; JPG, PNG ou WEBP, até 5 MB)<input ref={imageInputRef} type="file" accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp" onChange={event=>chooseImage(event.currentTarget.files?.[0]||null)} /></label>
      <p className="small-muted">A foto aparece em formato retrato nos detalhes do evento.</p>
      {displayedImage&&<div className="event-image-preview"><img src={displayedImage} alt="Prévia da foto do evento" /><div><strong>{imageFile?.name||'Foto atual'}</strong>{imageFile&&<span>{(imageFile.size/1024/1024).toFixed(2)} MB</span>}<button type="button" className="text-button danger-text" onClick={()=>{setImageFile(null);setRemoveImage(true);if(imageInputRef.current)imageInputRef.current.value=''}}>Remover foto</button></div></div>}
      {imageError&&<div className="alert alert-error" role="alert">{imageError}</div>}
      <label>Fechar entrada e saída (horas antes)<input name="cutoffHours" type="number" min="0" max="168" defaultValue={initial?.cutoff_hours??5} required /></label>
      <fieldset className="payment-event-settings"><legend>Pagamento antecipado</legend><p>Valores pré-preenchidos pelo owner. Valem para pagamentos e comprovantes deste evento.</p><div className="two-fields"><label>Reservar vaga por (minutos)<input name="paymentReservationMinutes" type="number" min="1" max="60" defaultValue={initial?.payment_reservation_minutes??paymentDefaults.reservationMinutes} required /></label><label>Reenviar após recusa (horas)<input name="proofResubmitHours" type="number" min="1" max="720" defaultValue={initial?.proof_resubmit_hours??paymentDefaults.resubmitHours} required /></label></div><label>Apagar comprovantes após o evento (dias)<input name="proofRetentionDays" type="number" min="1" max="3650" defaultValue={initial?.proof_retention_days??paymentDefaults.retentionDays} required /></label></fieldset>
      <div className="info-note">A lista da próxima semana abre automaticamente no dia seguinte ao evento (ex.: domingo, para o sábado seguinte).</div>
      <button className="button primary full" disabled={saving||(!activeModalities.length&&!initial?.modality_id)}>{saving?'Salvando…':initial?'Salvar alterações':'Publicar evento'}</button>
    </form>
  </section>
}

function GoogleLocationField({initial}:{initial?:EventItem}) {
  const searchRef = useRef<HTMLDivElement>(null)
  const [location,setLocation] = useState(initial?.location || '')
  const [placeId,setPlaceId] = useState(initial?.location_place_id || '')
  const [mapsStatus,setMapsStatus] = useState<'loading'|'ready'|'unavailable'|'error'>(
    import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim() ? 'loading' : 'unavailable'
  )
  const [locationError,setLocationError] = useState('')

  useEffect(() => {
    const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY?.trim()
    if (!apiKey) return
    let active = true
    let autocomplete: GooglePlaceAutocomplete | undefined
    let selectedListener: ((event: Event) => void) | undefined
    void loadGooglePlaces(apiKey).then(places => {
      if (!active || !searchRef.current) return
      autocomplete = new places.PlaceAutocompleteElement()
      autocomplete.placeholder = 'Busque um endereço ou estabelecimento'
      autocomplete.requestedLanguage = 'pt-BR'
      autocomplete.requestedRegion = 'BR'
      autocomplete.includedRegionCodes = ['br']
      autocomplete.style.display = 'block'
      autocomplete.style.width = '100%'
      selectedListener = event => {
        const selectedId = (event as GooglePlaceSelectEvent).placePrediction.placeId
        if (selectedId) {
          setPlaceId(selectedId)
          setLocationError('')
        } else {
          setLocationError('Não foi possível vincular esse local. Você ainda pode informar uma referência manualmente.')
        }
      }
      autocomplete.addEventListener('gmp-select', selectedListener)
      searchRef.current.replaceChildren(autocomplete)
      setMapsStatus('ready')
    }).catch(() => {
      if (active) setMapsStatus('error')
    })
    return () => {
      active = false
      if (autocomplete && selectedListener) autocomplete.removeEventListener('gmp-select', selectedListener)
      autocomplete?.remove()
    }
  }, [])

  return <>
    {mapsStatus !== 'unavailable' && mapsStatus !== 'error' && <div className="google-place-search"><strong>Buscar endereço no Google Maps</strong><div ref={searchRef} /></div>}
    <label>Referência do local<input
      name="location"
      value={location}
      onChange={event => setLocation(event.target.value)}
      placeholder="Ex.: portão de encontro"
      maxLength={200}
      autoComplete="off"
      required
    /></label>
    <input type="hidden" name="locationPlaceId" value={placeId} />
    {placeId && <p className="small-muted">Local do Google Maps vinculado. O nome e o endereço do Google não são armazenados.</p>}
    <p className="small-muted">{LOCATION_REFERENCE_GUIDANCE}</p>
    {mapsStatus === 'error' && <p className="small-muted" role="status">Não foi possível carregar as sugestões agora. Digite o endereço completo fornecido no Google Maps.</p>}
    {locationError && <p className="small-muted" role="status">{locationError}</p>}
  </>
}

function Profile({user,onSaveName,onChangePassword,onLogout}:{user:User;onSaveName:(name:string)=>Promise<void>;onChangePassword:(current:string,next:string)=>Promise<void>;onLogout:()=>void}) {
  const [name,setName]=useState(user.name);const[showPassword,setShowPassword]=useState(Boolean(user.pinResetRequired))
  return <main className="page profile-page"><div className="profile-header"><div className="avatar">{user.name.split(' ').map(x=>x[0]).slice(0,2).join('').toUpperCase()}</div><h1>{user.name}</h1><p>{user.phone}</p></div>{user.pinResetRequired&&<div className="info-note"><strong>Escolha uma nova senha para continuar.</strong><br/>Um organizador redefiniu seu acesso. Use a senha temporária que recebeu para criar uma senha pessoal.</div>}{!user.pinResetRequired&&<><form className="form-stack profile-form" onSubmit={e=>{e.preventDefault();void onSaveName(name)}}><label>Nome completo<input value={name} onChange={e=>setName(e.target.value)} required pattern=".*\\s+.*" title="Informe seu nome e sobrenome." /><small className="small-muted">Informe pelo menos seu nome e sobrenome.</small></label><button className="button secondary full">Salvar alterações</button></form><div className="info-note">Seu nome aparece na lista dos eventos. O telefone é visível só para os organizadores. Para trocar o telefone, fale com um organizador.</div><button className="button secondary full" onClick={()=>setShowPassword(!showPassword)}>Alterar senha</button></>}{showPassword&&<form className="form-stack pin-form" onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);void onChangePassword(String(f.get('current')),String(f.get('next')))}}><label>Senha atual<input name="current" type="password" minLength={6} maxLength={72} autoComplete="current-password" required /></label><label>Nova senha<input name="next" type="password" minLength={6} maxLength={72} autoComplete="new-password" required /></label><p className="small-muted">Use pelo menos 6 caracteres. Letras, números, espaços e símbolos são aceitos.</p><button className="button primary full">Salvar nova senha</button></form>}{!user.pinResetRequired&&<><details className="privacy"><summary>Privacidade</summary><p>Seu telefone é usado para identificar seu cadastro e é visível somente aos organizadores. Seu nome e status de pagamento aparecem na lista do evento para a comunidade. Você pode pedir a remoção do cadastro a um organizador.</p></details><button className="button secondary full" onClick={onLogout}>Sair deste aparelho</button></>}</main>
}

function SettingsForm({initial,onSave}:{initial:{whatsapp:string;defaultPix:string;recipientName:string;recipientCity:string;reservationMinutes:number;retentionDays:number;resubmitHours:number};onSave:(settings:{whatsapp:string;defaultPix:string;recipientName:string;recipientCity:string;reservationMinutes:number;retentionDays:number;resubmitHours:number})=>Promise<void>}) {
  const [values,setValues]=useState(initial)
  useEffect(()=>setValues(initial),[initial])
  return <form className="form-stack settings" onSubmit={e=>{e.preventDefault();void onSave(values)}}>
    <h2 className="section-title">Configurações da comunidade</h2>
    <label>WhatsApp do owner (DDI + DDD)<input value={values.whatsapp} onChange={e=>setValues({...values,whatsapp:e.target.value})} placeholder="5511999999999" inputMode="tel" /></label>
    <label>Chave Pix padrão<input value={values.defaultPix} onChange={e=>setValues({...values,defaultPix:e.target.value})} placeholder="Usada quando o evento não informa outra chave" maxLength={200} /></label>
    <h3>Dados do recebedor do Pix</h3>
    <p className="small-muted">Necessários para gerar o BR Code. Nome até 25 caracteres e cidade até 15.</p>
    <label>Nome do recebedor<input value={values.recipientName} onChange={e=>setValues({...values,recipientName:e.target.value})} maxLength={25} required /></label>
    <label>Cidade<input value={values.recipientCity} onChange={e=>setValues({...values,recipientCity:e.target.value})} maxLength={15} required /></label>
    <h3>Padrões para eventos pagos</h3>
    <div className="two-fields"><label>Reserva da vaga (minutos)<input type="number" min="1" max="60" value={values.reservationMinutes} onChange={e=>setValues({...values,reservationMinutes:Number(e.target.value)})} required /></label><label>Prazo de reenvio após recusa (horas)<input type="number" min="1" max="720" value={values.resubmitHours} onChange={e=>setValues({...values,resubmitHours:Number(e.target.value)})} required /></label></div>
    <label>Retenção do comprovante após o evento (dias)<input type="number" min="1" max="3650" value={values.retentionDays} onChange={e=>setValues({...values,retentionDays:Number(e.target.value)})} required /></label>
    <button className="button secondary">Salvar configurações</button>
  </form>
}
function Modal({title,children,onClose}:{title:string;children:React.ReactNode;onClose:()=>void}) {return <div className="modal-backdrop" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title"><button className="modal-close" onClick={onClose} aria-label="Fechar"><Icon name="close"/></button><h2 id="modal-title">{title}</h2>{children}</section></div>}
function auditLabel(action:string) {const labels:Record<string,string>={mark_paid:'Pagamento confirmado',mark_pending:'Pagamento desfeito',remove_registration:'Inscrição removida',reset_pin:'Senha redefinida',change_password:'Senha alterada',remove_person:'Pessoa removida',create_event:'Evento criado',close_event_series:'Série encerrada',export_modality_report:'Relatório de pagamentos exportado',export_occurrence_report:'Relatório do evento exportado',invite_organizer:'Organizador convidado',cancel_invitation:'Convite cancelado',remove_organizer:'Acesso de organizador removido',promote_waitlist:'Pessoa promovida da espera',offer_waitlist_vacancy:'Vaga oferecida à lista de espera',accept_waitlist_offer:'Vaga aceita da lista de espera',manual_waitlist_reservation:'Reserva manual iniciada',revoke_waitlist_offer_override:'Oferta alterada por prioridade administrativa',reorder_waitlist:'Ordem da fila alterada',revoke_waitlist_offer_reordered:'Oferta recalculada após reordenação',cancel_payment_reservation:'Reserva cancelada',expire_payment_reservation:'Reserva expirada',submit_payment_proof:'Comprovante enviado',replace_payment_proof:'Comprovante trocado',approve_payment_proof:'Comprovante aprovado',reject_payment_proof:'Comprovante recusado',remove_payment_proof:'Comprovante removido',expire_payment_proof:'Comprovante removido pela retenção',create_modality:'Modalidade criada',rename_modality:'Modalidade renomeada',archive_modality:'Modalidade arquivada',reactivate_modality:'Modalidade reativada',merge_modalities:'Modalidades mescladas',delete_modality:'Modalidade excluída'};return labels[action]||action.replaceAll('_',' ')}

const isTermsPage = location.pathname.replace(/\/+$/, '') === '/termos'
createRoot(document.getElementById('root')!).render(<React.StrictMode>{isTermsPage ? <TermsPage /> : <App />}</React.StrictMode>)
//