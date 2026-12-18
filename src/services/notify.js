/**
 * Email notification for new service registrations.
 * Uses Resend API (https://resend.com). Fire-and-forget — failures are logged, never thrown.
 *
 * Env vars:
 *   RESEND_API_KEY                — Resend API key (notifications disabled if unset)
 *   NOTIFY_EMAIL                  — Recipient email (default: hello@402index.io)
 *   NOTIFY_REGISTRATIONS_ENABLED  — Set to 'false' or '0' to disable registration emails
 *   NOTIFY_DOMAIN_COOLDOWN_MS     — Per-domain dedup window in ms (default: 3600000; 0 disables)
 */

const RESEND_API = 'https://api.resend.com/emails'
const DEFAULT_DOMAIN_COOLDOWN_MS = 60 * 60 * 1000 // 1 hour per domain
const DAILY_QUOTA_COOLDOWN_MS = 60 * 60 * 1000 // 1 hour on daily/burst 429
const MONTHLY_QUOTA_COOLDOWN_MS = 6 * 60 * 60 * 1000 // 6 hours on monthly_quota_exceeded 429
const MAX_TRACKED_DOMAINS = 500

let quotaBlockedUntil = 0
const recentDomains = new Map() // hostname -> lastNotifiedAt (ms)

function extractDomain(service) {
  if (service?.hostname) return String(service.hostname).toLowerCase()
  if (service?.url) {
    try {
      return new URL(service.url).hostname.toLowerCase()
    } catch {
      return null
    }
  }
  return null
}

function getDomainCooldownMs() {
  const raw = process.env.NOTIFY_DOMAIN_COOLDOWN_MS
  if (raw === undefined || raw === '') return DEFAULT_DOMAIN_COOLDOWN_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_DOMAIN_COOLDOWN_MS
}

function pruneRecentDomains(now, cooldownMs) {
  for (const [host, ts] of recentDomains) {
    if (now - ts >= cooldownMs) recentDomains.delete(host)
  }
  // Hard cap in case of high-cardinality host churn
  while (recentDomains.size > MAX_TRACKED_DOMAINS) {
    const oldest = recentDomains.keys().next().value
    recentDomains.delete(oldest)
  }
}

export function resetNotifyState() {
  quotaBlockedUntil = 0
  recentDomains.clear()
}

export function getNotifyState() {
  return {
    quotaBlockedUntil,
    trackedDomains: recentDomains.size,
  }
}

export async function sendRegistrationNotification(service, { now = Date.now } = {}) {
  const apiKey = process.env.RESEND_API_KEY
  if (!apiKey) return // Silently skip if not configured

  const enabled = process.env.NOTIFY_REGISTRATIONS_ENABLED
  if (enabled === 'false' || enabled === '0') return

  const ts = now()
  if (ts < quotaBlockedUntil) return

  const cooldownMs = getDomainCooldownMs()
  const domain = extractDomain(service)
  if (cooldownMs > 0 && domain) {
    const lastSent = recentDomains.get(domain)
    if (lastSent !== undefined && ts - lastSent < cooldownMs) return
    if (recentDomains.size >= MAX_TRACKED_DOMAINS) pruneRecentDomains(ts, cooldownMs)
    recentDomains.set(domain, ts)
  }

  const to = process.env.NOTIFY_EMAIL || 'hello@402index.io'
  const from = process.env.NOTIFY_FROM || '402index <notifications@402index.io>'
  const subject = `[402index] New registration: ${service.name}`
  const html = `
    <h2>New service registration</h2>
    <table>
      <tr><td><strong>Name</strong></td><td>${esc(service.name)}</td></tr>
      <tr><td><strong>URL</strong></td><td>${esc(service.url)}</td></tr>
      <tr><td><strong>Protocol</strong></td><td>${esc(service.protocol)}</td></tr>
      <tr><td><strong>Provider</strong></td><td>${esc(service.provider || '—')}</td></tr>
      <tr><td><strong>Contact</strong></td><td>${esc(service.contact_email || '—')}</td></tr>
      <tr><td><strong>Category</strong></td><td>${esc(service.category || '—')}</td></tr>
      <tr><td><strong>Status</strong></td><td>${esc(service.status || 'pending')}</td></tr>
    </table>
    <p>Review pending registrations: <a href="https://402index.io/admin">https://402index.io/admin</a></p>
  `

  try {
    const res = await fetch(RESEND_API, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to,
        subject,
        html,
      }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      if (res.status === 429) {
        const isMonthly = /monthly_quota_exceeded/i.test(body)
        const pauseMs = isMonthly ? MONTHLY_QUOTA_COOLDOWN_MS : DAILY_QUOTA_COOLDOWN_MS
        quotaBlockedUntil = now() + pauseMs
        console.error(`[notify] Resend API error 429 (pausing ${Math.round(pauseMs / 3600000)}h): ${body}`)
      } else {
        console.error(`[notify] Resend API error ${res.status}: ${body}`)
      }
    }
  } catch (err) {
    console.error('[notify] Failed to send email:', err.message)
  }
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
