'use strict'
/**
 * voiceRemoteConfig — ค่าตั้งค่าช่องเสียงอ่าน (Bing, Edge, Google) ที่ดึงจาก INKOS
 * อัปเดตได้โดยไม่ต้อง build แอปใหม่ (รูปแบบเดียวกับ helpers/aiRemoteConfig.cjs)
 *
 * ต้นแบบ INKIDEA electron/helpers/voiceRemoteConfig.cjs แก้ที่นั่นก่อนแล้วตามมาที่นี่
 *
 * แหล่ง: GET https://os.inkrealm.co/api/v1/voice_config (ETag / 304 / cache-control)
 * เก็บไว้ที่ userData (`voice-config.json`) — ใช้ทันทีตอนเปิด แล้วถามใหม่เบื้องหลังทุก 10 นาที (หมดเวลา 8 วินาที)
 * ตรวจทุกช่องตามสัญญาซ้ำในแอป: ค่าไหนผิดทิ้งเฉพาะค่านั้น ดึงไม่ได้หรือผิดทั้งไฟล์ = ค่าในตัวตามเดิม
 */
const fs = require('node:fs')
const path = require('node:path')

const SCHEMA = 1
const DEFAULT_VOICE_CONFIG_URL = 'https://os.inkrealm.co/api/v1/voice_config'
const CHANNELS = ['bing', 'edge', 'google']
const DEFAULT_ORDER = ['bing', 'edge', 'google']
const REFRESH_INTERVAL_MS = 10 * 60 * 1000
const FETCH_TIMEOUT_MS = 8000
const MESSAGE_MAX = 200
const UA_RE = /^[\x20-\x7E]{20,400}$/
const GEC_VERSION_RE = /^\d+-\d+(?:\.\d+){1,4}$/
const MAX_CHARS_MIN = 20
const MAX_CHARS_MAX = 5000
const MAX_URL_LENGTH = 500
const MAX_ETAG_LENGTH = 256

const CHANNEL_LABELS = {
  bing: 'Bing',
  edge: 'Edge',
  google: 'Google',
}

const CHANNEL_THAI_VOICES = {
  bing: [
    { id: 'th-TH-PremwadeeNeural', gender: 'female' },
    { id: 'th-TH-NiwatNeural', gender: 'male' },
  ],
  edge: [
    { id: 'th-TH-PremwadeeNeural', gender: 'female' },
    { id: 'th-TH-NiwatNeural', gender: 'male' },
  ],
  google: [
    { id: 'th', gender: 'female' },
  ],
}

const CHANNEL_DOMAIN_RULES = {
  bing: { protocol: 'https:', domains: ['bing.com'] },
  edge: { protocol: 'wss:', domains: ['bing.com', 'microsoft.com'] },
  google: { protocol: 'https:', domains: ['google.com', 'googleapis.com'] },
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

function defaultVoiceConfig() {
  return {
    schema: SCHEMA,
    updated_at: null,
    order: [...DEFAULT_ORDER],
    channels: {
      bing: { enabled: true, message: '', user_agent: null, page_url: null, tts_url: null, max_chars: null },
      edge: { enabled: true, message: '', gec_version: null, wss_url: null, max_chars: null },
      google: { enabled: true, message: '', endpoint: null, max_chars: null },
    },
  }
}

function validateChannelUrl(value, protocol, allowedDomains) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || !value || value.length > MAX_URL_LENGTH) return null
  if (/[\x00-\x20\x7F]/.test(value)) return null
  let u
  try {
    u = new URL(value)
  } catch {
    return null
  }
  if (u.protocol !== protocol) return null
  if (u.username || u.password) return null
  if (u.port) return null
  const host = u.hostname.toLowerCase()
  if (!host || host.endsWith('.') || host.startsWith('[')) return null
  if (!allowedDomains.some((d) => host === d || host.endsWith(`.${d}`))) return null
  return value
}

function validateMessage(value) {
  if (typeof value !== 'string' || value.length > MESSAGE_MAX) return ''
  return value
}

function validateUserAgent(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || !UA_RE.test(value)) return null
  return value
}

function validateGecVersion(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || value.length > 64 || !GEC_VERSION_RE.test(value)) return null
  return value
}

function validateMaxChars(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isInteger(value)) return null
  if (value < MAX_CHARS_MIN || value > MAX_CHARS_MAX) return null
  return value
}

function validateOrder(value) {
  if (!Array.isArray(value) || value.length !== CHANNELS.length) return null
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || !CHANNELS.includes(item) || seen.has(item)) return null
    seen.add(item)
  }
  return [...value]
}

function validateUpdatedAt(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 64) return null
  return value
}

/**
 * ตรวจค่าเสียงอ่านตามสัญญา — ค่าไหนผิดทิ้งเฉพาะค่านั้น ผิดทั้งไฟล์หรือปิดครบทุกช่องคืน null
 * @param {unknown} raw
 */
function validateVoiceConfig(raw) {
  if (!isObj(raw) || raw.schema !== SCHEMA) return null
  if (!isObj(raw.channels)) return null

  const order = validateOrder(raw.order) || [...DEFAULT_ORDER]
  const out = {
    schema: SCHEMA,
    updated_at: validateUpdatedAt(raw.updated_at),
    order,
    channels: {
      bing: { enabled: true, message: '', user_agent: null, page_url: null, tts_url: null, max_chars: null },
      edge: { enabled: true, message: '', gec_version: null, wss_url: null, max_chars: null },
      google: { enabled: true, message: '', endpoint: null, max_chars: null },
    },
  }

  const bingRaw = isObj(raw.channels.bing) ? raw.channels.bing : null
  if (bingRaw) {
    const rule = CHANNEL_DOMAIN_RULES.bing
    out.channels.bing = {
      enabled: typeof bingRaw.enabled === 'boolean' ? bingRaw.enabled : true,
      message: validateMessage(bingRaw.message),
      user_agent: validateUserAgent(bingRaw.user_agent),
      page_url: validateChannelUrl(bingRaw.page_url, rule.protocol, rule.domains),
      tts_url: validateChannelUrl(bingRaw.tts_url, rule.protocol, rule.domains),
      max_chars: validateMaxChars(bingRaw.max_chars),
    }
  }

  const edgeRaw = isObj(raw.channels.edge) ? raw.channels.edge : null
  if (edgeRaw) {
    const rule = CHANNEL_DOMAIN_RULES.edge
    out.channels.edge = {
      enabled: typeof edgeRaw.enabled === 'boolean' ? edgeRaw.enabled : true,
      message: validateMessage(edgeRaw.message),
      gec_version: validateGecVersion(edgeRaw.gec_version),
      wss_url: validateChannelUrl(edgeRaw.wss_url, rule.protocol, rule.domains),
      max_chars: validateMaxChars(edgeRaw.max_chars),
    }
  }

  const googleRaw = isObj(raw.channels.google) ? raw.channels.google : null
  if (googleRaw) {
    const rule = CHANNEL_DOMAIN_RULES.google
    out.channels.google = {
      enabled: typeof googleRaw.enabled === 'boolean' ? googleRaw.enabled : true,
      message: validateMessage(googleRaw.message),
      endpoint: validateChannelUrl(googleRaw.endpoint, rule.protocol, rule.domains),
      max_chars: validateMaxChars(googleRaw.max_chars),
    }
  }

  // ปิดครบทุกช่องไม่ได้
  if (!CHANNELS.some((ch) => out.channels[ch].enabled !== false)) return null
  return out
}

function resolveSafeMaxChars(remoteVal, safeLimit) {
  if (typeof remoteVal !== 'number' || !Number.isFinite(remoteVal)) return safeLimit
  return Math.min(safeLimit, Math.max(MAX_CHARS_MIN, Math.floor(remoteVal)))
}

function writeFileAtomicSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw err
  }
}

function sanitizeEtag(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ETAG_LENGTH || /[\r\n]/.test(trimmed)) return null
  return trimmed
}

/**
 * @param {{
 *   cacheFile: string,
 *   url?: string,
 *   agent?: string,
 *   appVersion?: () => string,
 *   timeoutMs?: number,
 *   refreshIntervalMs?: number,
 *   fetchImpl?: typeof fetch,
 *   onApply?: (cfg: object) => void,
 *   log?: { warn?: Function, info?: Function },
 * }} opts
 */
function createVoiceRemoteConfig(opts) {
  const fetchImpl = opts.fetchImpl || ((url, init) => fetch(url, init))
  const url = opts.url || DEFAULT_VOICE_CONFIG_URL
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : FETCH_TIMEOUT_MS
  const refreshIntervalMs = Number.isFinite(opts.refreshIntervalMs) && opts.refreshIntervalMs > 0
    ? opts.refreshIntervalMs
    : REFRESH_INTERVAL_MS
  const etagFile = `${opts.cacheFile}.etag`

  let current = null
  let etag = null
  let inFlight = null
  let timer = null

  function apply(cfg) {
    current = cfg
    try {
      opts.onApply?.(cfg)
    } catch (err) {
      opts.log?.warn?.('[voice-config] apply failed', { error: String(err && err.message ? err.message : err) })
    }
  }

  function saveEtag(nextEtag) {
    try {
      if (nextEtag) {
        writeFileAtomicSync(etagFile, nextEtag)
      } else if (fs.existsSync(etagFile)) {
        fs.unlinkSync(etagFile)
      }
    } catch { /* ignore */ }
  }

  function loadCached() {
    try {
      const raw = JSON.parse(fs.readFileSync(opts.cacheFile, 'utf8'))
      const cfg = validateVoiceConfig(raw)
      if (!cfg) {
        etag = null
        return current
      }
      try {
        etag = sanitizeEtag(fs.readFileSync(etagFile, 'utf8'))
      } catch {
        etag = null
      }
      apply(cfg)
    } catch {
      // ไม่มีไฟล์หรือไฟล์เสีย = ใช้ค่าในตัวและไม่ส่ง ETag เก่า
      etag = null
    }
    return current
  }

  async function refresh() {
    if (inFlight) return inFlight
    inFlight = (async () => {
      const controller = new AbortController()
      const timerId = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const ver = typeof opts.appVersion === 'function' ? opts.appVersion() : 'dev'
        const headers = {
          Accept: 'application/json',
          'user-agent': `${opts.agent || 'INKTTS'}/${ver} (+desktop app)`,
        }
        if (etag && current) headers['If-None-Match'] = etag

        const res = await fetchImpl(url, { headers, signal: controller.signal })
        if (res.status === 304) {
          const nextEtag = sanitizeEtag(res.headers?.get?.('etag'))
          if (nextEtag) {
            etag = nextEtag
            saveEtag(etag)
          }
          return current
        }
        if (!res.ok) return current
        let raw
        try {
          raw = await res.json()
        } catch {
          return current
        }
        const cfg = validateVoiceConfig(raw)
        if (!cfg) return current
        const nextEtag = sanitizeEtag(res.headers?.get?.('etag'))
        try {
          writeFileAtomicSync(opts.cacheFile, JSON.stringify(cfg, null, 2))
        } catch {
          // เขียนลงดิสก์ไม่ได้ก็ยังใช้ค่าในหน่วยความจำ
        }
        etag = nextEtag
        saveEtag(etag)
        apply(cfg)
        return cfg
      } catch {
        return current
      } finally {
        clearTimeout(timerId)
      }
    })()
    try {
      return await inFlight
    } finally {
      inFlight = null
    }
  }

  function start() {
    loadCached()
    void refresh()
    if (!timer) {
      timer = setInterval(() => { void refresh() }, refreshIntervalMs)
      timer.unref?.()
    }
  }

  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  return {
    loadCached,
    refresh,
    start,
    stop,
    get: () => current,
    getEtag: () => etag,
  }
}

let activeInstance = null
let testOverride = null

function initDefaultVoiceConfig({ userDataDir, appVersion, fetchImpl, url, log, refreshIntervalMs, timeoutMs } = {}) {
  if (activeInstance) activeInstance.stop()
  const cacheFile = path.join(userDataDir, 'voice-config.json')
  activeInstance = createVoiceRemoteConfig({
    cacheFile,
    url,
    appVersion,
    fetchImpl,
    log,
    refreshIntervalMs,
    timeoutMs,
  })
  activeInstance.start()
  return activeInstance
}

function stopDefaultVoiceConfig() {
  if (activeInstance) {
    activeInstance.stop()
    activeInstance = null
  }
}

function setActiveVoiceRemoteConfig(instance) {
  activeInstance = instance || null
}

function setVoiceConfigForTest(rawOrNull) {
  if (rawOrNull === null || rawOrNull === undefined) {
    testOverride = null
    return null
  }
  testOverride = validateVoiceConfig(rawOrNull)
  return testOverride
}

function getVoiceConfig() {
  if (testOverride) return testOverride
  const loaded = activeInstance?.get?.()
  return loaded || defaultVoiceConfig()
}

/** ล้มติดกันกี่ท่อนจึงถาม INKOS ใหม่ทันที และเว้นอย่างน้อยเท่าไรระหว่างครั้ง */
const FAILS_BEFORE_REFRESH = 3
const FAIL_REFRESH_GAP_MS = 60 * 1000
let failStreak = 0
let lastFailRefreshAt = 0

/** ช่องเสียงล้มติดกันหลายท่อน = ดึงค่าใหม่เลย ไม่รอรอบ 10 นาที · งานที่ทำอยู่ใช้ค่าเดิมจนจบ งานถัดไปได้ค่าใหม่ */
function noteVoiceResult(ok, now = Date.now()) {
  failStreak = ok ? 0 : failStreak + 1
  if (failStreak < FAILS_BEFORE_REFRESH || now - lastFailRefreshAt < FAIL_REFRESH_GAP_MS) return false
  lastFailRefreshAt = now
  void activeInstance?.refresh?.()
  return true
}

function getVoiceOrder(config) {
  const cfg = config || getVoiceConfig()
  return Array.isArray(cfg?.order) && cfg.order.length === CHANNELS.length
    ? [...cfg.order]
    : [...DEFAULT_ORDER]
}

function getChannelConfig(channel, config) {
  const cfg = config || getVoiceConfig()
  const def = defaultVoiceConfig().channels[channel]
  return cfg?.channels?.[channel] ? { ...def, ...cfg.channels[channel] } : def
}

function defaultVoiceOf(channel) {
  return CHANNEL_THAI_VOICES[channel]?.[0]?.id || ''
}

function voiceGender(channel, voiceId) {
  const list = CHANNEL_THAI_VOICES[channel] || []
  const hit = list.find((v) => v.id === voiceId)
  return hit ? hit.gender : null
}

function modeOfChannel(channel) {
  return channel === 'google' ? 'google' : 'edge'
}

function formatChannelDisabledMessage(fromChannel, toChannel, remoteMessage) {
  const custom = typeof remoteMessage === 'string' ? remoteMessage.trim() : ''
  if (custom) return custom
  const fromLabel = CHANNEL_LABELS[fromChannel] || fromChannel
  const toLabel = CHANNEL_LABELS[toChannel] || toChannel
  return `เสียง ${fromLabel} ขัดข้อง ใช้ ${toLabel} แทน`
}

function formatNoMatchingVoiceMessage(fromChannel, candidates, gender, remoteMessage) {
  const fromLabel = CHANNEL_LABELS[fromChannel] || fromChannel
  const custom = typeof remoteMessage === 'string' ? remoteMessage.trim() : ''
  const head = custom || `เสียง ${fromLabel} ขัดข้อง`
  const nextNames = candidates.map((c) => CHANNEL_LABELS[c] || c).join(', ')
  const genderLabel = gender === 'male' ? 'เพศชาย' : gender === 'female' ? 'เพศหญิง' : 'ที่ตรงกัน'
  return `${head} ช่องสำรองที่เปิดอยู่ (${nextNames}) ไม่มีเสียงไทย${genderLabel} จึงหยุดงานเพื่อไม่ให้เปลี่ยนเสียงกลางเรื่อง`
}

function formatAllDisabledMessage(fromChannel, remoteMessage) {
  const fromLabel = CHANNEL_LABELS[fromChannel] || fromChannel
  const custom = typeof remoteMessage === 'string' ? remoteMessage.trim() : ''
  const head = custom || `เสียง ${fromLabel} ขัดข้อง`
  return `${head} และไม่มีช่องเสียงสำรองที่เปิดอยู่ จึงหยุดงาน`
}

/**
 * ตัดสินช่องเสียงและเสียงที่ใช้จริงตอนเริ่มงาน (snapshot ครั้งเดียวต่องาน)
 * - ช่องที่ขอเปิดอยู่ = ใช้ตามเดิม
 * - ช่องที่ขอปิด = ไปช่องที่เปิดอยู่และใช้เสียงเดิมได้ก่อน ไม่มีแล้วจึงไปช่องถัดไปตาม order ที่มีเสียงไทยเพศเดียวกัน
 * - ไม่มีเสียงคู่กันในช่องถัดไป = คืน ok: false พร้อมข้อความแจ้งผู้ใช้เพื่อหยุดงาน
 */
function resolveJobChannel({ requestedChannel, voice, config } = {}) {
  if (!CHANNELS.includes(requestedChannel)) {
    return {
      ok: true,
      switched: false,
      channel: requestedChannel,
      mode: requestedChannel,
      voice: voice || '',
      message: '',
    }
  }
  const cfg = config || getVoiceConfig()
  const reqCfg = getChannelConfig(requestedChannel, cfg)
  const reqVoice = voice || defaultVoiceOf(requestedChannel)
  if (reqCfg.enabled !== false) {
    return {
      ok: true,
      switched: false,
      from: requestedChannel,
      to: requestedChannel,
      channel: requestedChannel,
      mode: modeOfChannel(requestedChannel),
      edgeChannel: requestedChannel === 'bing' ? 'bing' : (requestedChannel === 'edge' ? 'edge' : undefined),
      voice: reqVoice,
      message: '',
    }
  }

  const order = getVoiceOrder(cfg)
  const candidates = order.filter((c) => c !== requestedChannel && getChannelConfig(c, cfg).enabled !== false)
  if (candidates.length === 0) {
    return {
      ok: false,
      switched: false,
      from: requestedChannel,
      error: formatAllDisabledMessage(requestedChannel, reqCfg.message),
    }
  }

  const targetGender = voiceGender(requestedChannel, reqVoice)
  const pick = (match) => {
    for (const cand of candidates) {
      const hit = (CHANNEL_THAI_VOICES[cand] || []).find(match)
      if (hit) return { cand, voice: hit.id }
    }
    return null
  }
  const found = pick((v) => v.id === reqVoice) || (targetGender ? pick((v) => v.gender === targetGender) : null)
  if (found) {
    return {
      ok: true,
      switched: true,
      from: requestedChannel,
      to: found.cand,
      channel: found.cand,
      mode: modeOfChannel(found.cand),
      edgeChannel: found.cand === 'google' ? undefined : found.cand,
      voice: found.voice,
      message: formatChannelDisabledMessage(requestedChannel, found.cand, reqCfg.message),
    }
  }

  return {
    ok: false,
    switched: false,
    from: requestedChannel,
    candidates,
    error: formatNoMatchingVoiceMessage(requestedChannel, candidates, targetGender, reqCfg.message),
  }
}

module.exports = {
  VOICE_CONFIG_SCHEMA: SCHEMA,
  DEFAULT_VOICE_CONFIG_URL,
  VOICE_CHANNELS: CHANNELS,
  DEFAULT_VOICE_ORDER: DEFAULT_ORDER,
  REFRESH_INTERVAL_MS,
  FETCH_TIMEOUT_MS,
  CHANNEL_LABELS,
  CHANNEL_THAI_VOICES,
  CHANNEL_DOMAIN_RULES,
  defaultVoiceConfig,
  validateVoiceConfig,
  validateChannelUrl,
  resolveSafeMaxChars,
  createVoiceRemoteConfig,
  initDefaultVoiceConfig,
  stopDefaultVoiceConfig,
  setActiveVoiceRemoteConfig,
  setVoiceConfigForTest,
  getVoiceConfig,
  noteVoiceResult,
  getVoiceOrder,
  getChannelConfig,
  voiceGender,
  formatChannelDisabledMessage,
  resolveJobChannel,
}
