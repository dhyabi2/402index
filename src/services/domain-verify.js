import { randomBytes, randomUUID, createHash } from 'crypto'
import { constantTimeEqual } from '../util/constant-time.js'
import db, { suppressBazaarUrl, deleteVecEmbedding } from '../db.js'
import { isBlockedScheme, resolveAndCheck } from '../health/checker.js'

const TOKEN_BYTES = 32
const CLAIM_EXPIRY_HOURS = 72
const MAX_RESPONSE_BYTES = 1024
const VERIFY_TIMEOUT_MS = 5000

// Lazy-initialized prepared statements
const stmts = {}
function stmt(key, sql) {
  if (!stmts[key]) stmts[key] = db.prepare(sql)
  return stmts[key]
}

/**
 * Constant-time token comparison to prevent timing attacks.
 * The stored value (a) is already SHA-256(token). Hash the submitted value (b) before comparing.
 */
function tokensMatch(storedHash, submittedRaw) {
  const submittedHash = createHash('sha256').update(submittedRaw).digest('hex')
  return constantTimeEqual(storedHash, submittedHash)
}

/**
 * Compare received .well-known content against the stored hash.
 * Both sides are SHA-256(token) — direct constant-time comparison.
 * @param {string} receivedContent - Content from .well-known file (may have whitespace)
 * @param {string} storedHash - SHA-256 hash of token from database
 * @returns {boolean}
 */
export function hashMatchesToken(receivedContent, storedHash) {
  const received = (receivedContent || '').trim().toLowerCase()
  const expected = (storedHash || '').toLowerCase()
  return constantTimeEqual(received, expected)
}

const MAX_LENGTHS = { name: 200, description: 2000, category: 100, payment_asset: 50, payment_network: 50, http_method: 10 }
const EDITABLE_FIELDS = ['name', 'description', 'category', 'price_usd', 'price_sats', 'payment_asset', 'payment_network', 'http_method']
const VALID_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE'])

/**
 * Validate domain format — hostname only, no protocol/path/port/IP.
 * @returns {string|null} Error message or null if valid
 */
export function validateDomain(domain) {
  if (!domain || typeof domain !== 'string' || !domain.trim()) {
    return 'domain is required'
  }

  const trimmed = domain.trim().toLowerCase()

  if (trimmed.includes('://')) {
    return 'domain must not include protocol (use "api.example.com" not "https://api.example.com")'
  }
  if (trimmed.includes('/')) {
    return 'domain must not include path'
  }
  if (trimmed.includes(':')) {
    return 'domain must not include port'
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(trimmed)) {
    return 'domain must not be an IP address'
  }
  if (trimmed.includes('[') || trimmed.includes(']')) {
    return 'domain must not be an IP address'
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(trimmed)) {
    return 'invalid domain format'
  }

  return null
}

/**
 * Initiate a domain claim — generates verification token and stores pending claim.
 */
export function initiateClaim(domain, contactEmail) {
  const error = validateDomain(domain)
  if (error) return { error, status: 400 }

  const normalizedDomain = domain.trim().toLowerCase()

  const existing = stmt('getClaimByDomain',
    'SELECT * FROM domain_claims WHERE domain = ?'
  ).get(normalizedDomain)

  if (existing && existing.status === 'verified') {
    return { error: 'Domain already verified', status: 409 }
  }

  const token = randomBytes(TOKEN_BYTES).toString('hex')
  const hash = createHash('sha256').update(token).digest('hex')
  const expiresAt = new Date(Date.now() + CLAIM_EXPIRY_HOURS * 60 * 60 * 1000)
    .toISOString().replace('T', ' ').slice(0, 19)

  const data = {
    domain: normalizedDomain,
    verification_token: token,
    verification_hash: hash,
    verification_url: `https://${normalizedDomain}/.well-known/402index-verify.txt`,
    instructions: `Place a text file at the URL above containing only this hash: ${hash}`,
  }

  if (existing && existing.status === 'pending') {
    stmt('updatePendingClaim',
      "UPDATE domain_claims SET verification_token = ?, token_hashed = 1, expires_at = ?, contact_email = ?, claimed_at = datetime('now') WHERE domain = ? AND status = 'pending'"
    ).run(hash, expiresAt, contactEmail || null, normalizedDomain)
    return { status: 200, data }
  }

  // Expired or revoked claims get replaced
  if (existing && (existing.status === 'expired' || existing.status === 'revoked')) {
    stmt('replaceExpiredOrRevokedClaim',
      "UPDATE domain_claims SET verification_token = ?, token_hashed = 1, status = 'pending', expires_at = ?, contact_email = ?, claimed_at = datetime('now'), verified_at = NULL WHERE domain = ? AND status IN ('expired', 'revoked')"
    ).run(hash, expiresAt, contactEmail || null, normalizedDomain)
    return { status: 201, data }
  }

  // New claim
  stmt('insertClaim',
    'INSERT INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at, contact_email) VALUES (?, ?, ?, 1, ?, ?, ?)'
  ).run(randomUUID(), normalizedDomain, hash, 'pending', expiresAt, contactEmail || null)

  return { status: 201, data }
}

/**
 * Verify a pending domain claim by fetching the well-known file.
 * @param {string} domain
 * @param {object} [opts]
 * @param {Function} [opts.fetchFn] — override fetch for testing
 */
export async function verifyClaim(domain, { fetchFn = fetch } = {}) {
  const error = validateDomain(domain)
  if (error) return { error, status: 400 }

  const normalizedDomain = domain.trim().toLowerCase()

  const claim = stmt('getClaimByDomain',
    'SELECT * FROM domain_claims WHERE domain = ?'
  ).get(normalizedDomain)

  if (!claim) {
    return { error: 'No claim found for this domain', status: 404 }
  }

  if (claim.status === 'verified') {
    return { error: 'Domain already verified', status: 409 }
  }

  // Check expiration for pending claims
  if (claim.status === 'pending') {
    const expiresAt = new Date(claim.expires_at + 'Z')
    if (expiresAt < new Date()) {
      stmt('expireClaim',
        "UPDATE domain_claims SET status = 'expired' WHERE id = ?"
      ).run(claim.id)
      return { error: 'Claim has expired. Please initiate a new claim.', status: 410 }
    }
  }

  if (claim.status === 'expired') {
    return { error: 'Claim has expired. Please initiate a new claim.', status: 410 }
  }

  if (claim.status === 'revoked') {
    return { error: 'Domain claim has been revoked. Initiate a new claim.', status: 410 }
  }

  const verifyUrl = `https://${normalizedDomain}/.well-known/402index-verify.txt`

  // SSRF protection — block non-http(s) schemes and private IPs
  if (isBlockedScheme(verifyUrl)) {
    return { error: 'Blocked URL scheme', status: 422 }
  }

  const blockReason = await resolveAndCheck(verifyUrl)
  if (blockReason) {
    return { error: `SSRF protection: ${blockReason}`, status: 422 }
  }

  // Update last check timestamp
  stmt('updateLastCheck',
    "UPDATE domain_claims SET last_check_at = datetime('now') WHERE id = ?"
  ).run(claim.id)

  // Fetch the verification file
  let response
  try {
    response = await fetchFn(verifyUrl, {
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      redirect: 'manual',
      headers: { 'User-Agent': '402index-verifier/1.0' },
    })
  } catch (err) {
    const msg = (err.name === 'TimeoutError' || err.code === 'ABORT_ERR')
      ? 'Connection timed out'
      : `Connection failed: ${err.message}`
    return { error: msg, status: 422 }
  }

  // Reject redirects — prevents cross-domain verification attacks
  if (response.status >= 300 && response.status < 400) {
    return { error: 'Verification URL returned a redirect. The file must be served directly from the domain, not via redirect.', status: 422 }
  }

  if (response.status !== 200) {
    return { error: `Verification URL returned HTTP ${response.status}`, status: 422 }
  }

  // Pre-check Content-Length if available to avoid reading oversized responses into memory.
  // Note: streaming responses without Content-Length still fall through to the post-read check.
  const contentLength = response.headers?.get?.('content-length')
  if (contentLength && parseInt(contentLength, 10) > MAX_RESPONSE_BYTES) {
    return { error: 'Verification file exceeds maximum size of 1KB', status: 422 }
  }

  // Read response body with size limit
  let body
  try {
    body = await response.text()
  } catch (err) {
    return { error: `Failed to read verification file: ${err.message}`, status: 422 }
  }

  if (body.length > MAX_RESPONSE_BYTES) {
    return { error: 'Verification file exceeds maximum size of 1KB', status: 422 }
  }

  // Compare hash — provider posts SHA-256(token), we hash our stored token and compare
  const receivedContent = body.trim()
  if (!hashMatchesToken(receivedContent, claim.verification_token)) {
    return { error: 'Hash mismatch. The verification file must contain the SHA-256 hash of your verification token.', status: 422 }
  }

  // Mark as verified (atomic — single UPDATE with status guard)
  stmt('verifyClaim',
    "UPDATE domain_claims SET status = 'verified', verified_at = datetime('now') WHERE id = ? AND status = 'pending'"
  ).run(claim.id)

  // Flag all services under this domain as domain-verified (protects from poller overwrites)
  db.prepare(
    "UPDATE services SET domain_verified = 1 WHERE hostname = ? AND (status = 'active' OR status IS NULL)"
  ).run(normalizedDomain)

  // Retroactively approve all pending services from this newly verified domain
  const retroApproved = db.prepare(
    `UPDATE services SET status = 'active', approval_reason = 'domain-verified', updated_at = datetime('now')
     WHERE status = 'pending' AND (provider_deleted = 0 OR provider_deleted IS NULL) AND hostname = ?`
  ).run(normalizedDomain)
  if (retroApproved.changes > 0) {
    console.log(`[domain-verify] Retroactively approved ${retroApproved.changes} pending services for ${normalizedDomain}`)
  }

  // Count services under this domain
  const serviceCount = db.prepare(
    "SELECT COUNT(*) as c FROM services WHERE hostname = ? AND (status = 'active' OR status IS NULL)"
  ).get(normalizedDomain).c

  return {
    status: 200,
    data: {
      domain: normalizedDomain,
      status: 'verified',
      services_count: serviceCount,
      retroactively_approved: retroApproved.changes,
    },
  }
}

/**
 * Initiate a zero-downtime token rotation for an already-verified domain.
 * Generates a new token/hash stored in rotation_token without touching the
 * active verification_token or services.domain_verified until proven via .well-known.
 */
export function initiateRotation(domain) {
  const error = validateDomain(domain)
  if (error) return { error, status: 400 }

  const normalizedDomain = domain.trim().toLowerCase()
  const claim = stmt('getClaimByDomain',
    'SELECT * FROM domain_claims WHERE domain = ?'
  ).get(normalizedDomain)

  if (!claim) {
    return { error: 'No claim found for this domain', status: 404 }
  }
  if (claim.status !== 'verified') {
    return { error: 'Domain is not verified. Use POST /api/v1/claim instead.', status: 409 }
  }

  const token = randomBytes(TOKEN_BYTES).toString('hex')
  const hash = createHash('sha256').update(token).digest('hex')
  const expiresAt = new Date(Date.now() + CLAIM_EXPIRY_HOURS * 60 * 60 * 1000)
    .toISOString().replace('T', ' ').slice(0, 19)

  stmt('setRotationToken',
    "UPDATE domain_claims SET rotation_token = ?, rotation_expires_at = ? WHERE domain = ? AND status = 'verified'"
  ).run(hash, expiresAt, normalizedDomain)

  return {
    status: 200,
    data: {
      domain: normalizedDomain,
      verification_token: token,
      verification_hash: hash,
      verification_url: `https://${normalizedDomain}/.well-known/402index-verify.txt`,
      expires_at: expiresAt,
      instructions: `Replace the file at the URL above with only this hash: ${hash}, then call POST /api/v1/claim/rotate/verify. Your existing verification stays active until confirmed.`,
    },
  }
}

/**
 * Complete a pending token rotation by verifying the new hash at /.well-known/402index-verify.txt.
 */
export async function verifyRotation(domain, { fetchFn = fetch } = {}) {
  const error = validateDomain(domain)
  if (error) return { error, status: 400 }

  const normalizedDomain = domain.trim().toLowerCase()
  const claim = stmt('getClaimByDomain',
    'SELECT * FROM domain_claims WHERE domain = ?'
  ).get(normalizedDomain)

  if (!claim || claim.status !== 'verified') {
    return { error: 'No verified claim found for this domain', status: 404 }
  }
  if (!claim.rotation_token) {
    return { error: 'No pending token rotation for this domain. Call POST /api/v1/claim/rotate first.', status: 404 }
  }
  if (claim.rotation_expires_at && new Date(claim.rotation_expires_at + 'Z') < new Date()) {
    stmt('clearRotationToken',
      'UPDATE domain_claims SET rotation_token = NULL, rotation_expires_at = NULL WHERE id = ?'
    ).run(claim.id)
    return { error: 'Rotation request has expired. Call POST /api/v1/claim/rotate again.', status: 410 }
  }

  const verifyUrl = `https://${normalizedDomain}/.well-known/402index-verify.txt`

  if (isBlockedScheme(verifyUrl)) {
    return { error: 'Blocked URL scheme', status: 422 }
  }
  const blockReason = await resolveAndCheck(verifyUrl)
  if (blockReason) {
    return { error: `SSRF protection: ${blockReason}`, status: 422 }
  }

  let response
  try {
    response = await fetchFn(verifyUrl, {
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      redirect: 'manual',
      headers: { 'User-Agent': '402index-verifier/1.0' },
    })
  } catch (err) {
    const msg = (err.name === 'TimeoutError' || err.code === 'ABORT_ERR')
      ? 'Connection timed out'
      : `Connection failed: ${err.message}`
    return { error: msg, status: 422 }
  }

  if (response.status >= 300 && response.status < 400) {
    return { error: 'Verification URL returned a redirect. The file must be served directly from the domain, not via redirect.', status: 422 }
  }
  if (response.status !== 200) {
    return { error: `Verification URL returned HTTP ${response.status}`, status: 422 }
  }

  const contentLength = response.headers?.get?.('content-length')
  if (contentLength && parseInt(contentLength, 10) > MAX_RESPONSE_BYTES) {
    return { error: 'Verification file exceeds maximum size of 1KB', status: 422 }
  }

  let body
  try {
    body = await response.text()
  } catch (err) {
    return { error: `Failed to read verification file: ${err.message}`, status: 422 }
  }

  if (body.length > MAX_RESPONSE_BYTES) {
    return { error: 'Verification file exceeds maximum size of 1KB', status: 422 }
  }

  const receivedContent = body.trim()
  if (!hashMatchesToken(receivedContent, claim.rotation_token)) {
    return { error: 'Hash mismatch. The verification file must contain the SHA-256 hash from your rotation request.', status: 422 }
  }

  stmt('commitRotation',
    `UPDATE domain_claims
     SET verification_token = rotation_token,
         token_hashed = 1,
         rotation_token = NULL,
         rotation_expires_at = NULL,
         verified_at = datetime('now'),
         last_check_at = datetime('now')
     WHERE id = ? AND status = 'verified' AND rotation_token IS NOT NULL`
  ).run(claim.id)

  db.prepare(
    "UPDATE services SET domain_verified = 1 WHERE hostname = ? AND (status = 'active' OR status IS NULL)"
  ).run(normalizedDomain)

  const serviceCount = db.prepare(
    "SELECT COUNT(*) as c FROM services WHERE hostname = ? AND (status = 'active' OR status IS NULL)"
  ).get(normalizedDomain).c

  return {
    status: 200,
    data: {
      domain: normalizedDomain,
      status: 'verified',
      rotated: true,
      services_count: serviceCount,
    },
  }
}

/**
 * Edit a service listing using domain verification credentials.
 */
export function editService(serviceId, { domain, verification_token, ...updates }) {
  if (!domain || !verification_token) {
    return { error: 'domain and verification_token are required', status: 400 }
  }

  const normalizedDomain = (typeof domain === 'string' ? domain : '').trim().toLowerCase()

  // Look up verified claim
  const claim = stmt('getVerifiedClaim',
    "SELECT * FROM domain_claims WHERE domain = ? AND status = 'verified'"
  ).get(normalizedDomain)

  if (!claim) {
    return { error: 'No verified claim for this domain', status: 403 }
  }

  // Verify token — constant-time comparison
  if (!tokensMatch(claim.verification_token, verification_token)) {
    return { error: 'Invalid verification token', status: 403 }
  }

  // Look up service
  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(serviceId)
  if (!service) {
    return { error: 'Service not found', status: 404 }
  }

  // Cannot edit a soft-deleted service
  if (service.provider_deleted === 1) {
    return { error: 'Service not found', status: 404 }
  }

  // Verify domain match — service URL hostname must equal claimed domain
  let serviceHostname
  try {
    serviceHostname = new URL(service.url).hostname
  } catch {
    return { error: 'Service URL is malformed', status: 500 }
  }

  if (serviceHostname !== normalizedDomain) {
    return { error: 'Service URL hostname does not match claimed domain', status: 403 }
  }

  // Validate and collect updates
  const fieldsToUpdate = {}
  for (const field of EDITABLE_FIELDS) {
    if (updates[field] !== undefined) {
      if (MAX_LENGTHS[field] && String(updates[field]).length > MAX_LENGTHS[field]) {
        return { error: `${field} exceeds maximum length of ${MAX_LENGTHS[field]} characters`, status: 400 }
      }
      fieldsToUpdate[field] = updates[field]
    }
  }

  // Numeric validation for price fields
  if (fieldsToUpdate.price_usd !== undefined) {
    if (typeof fieldsToUpdate.price_usd !== 'number' || !Number.isFinite(fieldsToUpdate.price_usd)) {
      return { error: 'price_usd must be a number', status: 400 }
    }
    if (fieldsToUpdate.price_usd < 0) {
      return { error: 'price_usd must be non-negative', status: 400 }
    }
  }
  if (fieldsToUpdate.price_sats !== undefined) {
    if (typeof fieldsToUpdate.price_sats !== 'number' || !Number.isFinite(fieldsToUpdate.price_sats)) {
      return { error: 'price_sats must be a number', status: 400 }
    }
    if (fieldsToUpdate.price_sats < 0) {
      return { error: 'price_sats must be non-negative', status: 400 }
    }
    if (!Number.isInteger(fieldsToUpdate.price_sats)) {
      return { error: 'price_sats must be an integer', status: 400 }
    }
  }

  if (fieldsToUpdate.http_method !== undefined) {
    if (typeof fieldsToUpdate.http_method !== 'string') {
      return { error: 'http_method must be a string (GET, POST, PUT, or DELETE)', status: 400 }
    }
    const upper = fieldsToUpdate.http_method.trim().toUpperCase()
    if (!VALID_HTTP_METHODS.has(upper)) {
      return { error: `Invalid http_method "${fieldsToUpdate.http_method}". Must be one of: GET, POST, PUT, DELETE`, status: 400 }
    }
    fieldsToUpdate.http_method = upper
  }

  if (Object.keys(fieldsToUpdate).length === 0) {
    return { error: 'No valid fields to update', status: 400 }
  }

  // Build and execute UPDATE
  const setClauses = Object.keys(fieldsToUpdate).map(f => `${f} = @${f}`)
  setClauses.push('domain_verified = 1')
  setClauses.push("updated_at = datetime('now')")

  db.prepare(`UPDATE services SET ${setClauses.join(', ')} WHERE id = @id`)
    .run({ ...fieldsToUpdate, id: serviceId })

  // Return updated service
  const updated = db.prepare('SELECT * FROM services WHERE id = ?').get(serviceId)

  return { status: 200, data: updated }
}

/**
 * Revoke a verified domain claim. Requires the current token to authorize.
 */
export function revokeClaim(domain, verificationToken) {
  if (!domain || !verificationToken) {
    return { error: 'domain and verification_token are required', status: 400 }
  }

  const error = validateDomain(domain)
  if (error) return { error, status: 400 }

  const normalizedDomain = domain.trim().toLowerCase()

  const claim = stmt('getClaimByDomain',
    'SELECT * FROM domain_claims WHERE domain = ?'
  ).get(normalizedDomain)

  if (!claim) {
    return { error: 'No claim found for this domain', status: 404 }
  }

  if (claim.status !== 'verified') {
    return { error: 'No verified claim for this domain', status: 403 }
  }

  // Constant-time token comparison
  if (!tokensMatch(claim.verification_token, verificationToken)) {
    return { error: 'Invalid verification token', status: 403 }
  }

  stmt('revokeClaim',
    "UPDATE domain_claims SET status = 'revoked' WHERE domain = ? AND status = 'verified'"
  ).run(normalizedDomain)

  // Reset domain_verified flag so pollers can update these services again
  db.prepare(
    "UPDATE services SET domain_verified = 0 WHERE hostname = ? AND (status = 'active' OR status IS NULL)"
  ).run(normalizedDomain)

  return {
    status: 200,
    data: {
      domain: normalizedDomain,
      status: 'revoked',
      message: 'Domain claim revoked. Initiate a new claim to re-verify.',
    },
  }
}

/**
 * Soft-delete a service listing using domain verification credentials.
 * Sets provider_deleted=1 and deleted_at timestamp. Does NOT remove the row.
 */
export function deleteService(serviceId, { domain, verification_token }) {
  if (!domain || !verification_token) {
    return { error: 'domain and verification_token are required', status: 400 }
  }

  const normalizedDomain = (typeof domain === 'string' ? domain : '').trim().toLowerCase()

  const claim = stmt('getVerifiedClaim',
    "SELECT * FROM domain_claims WHERE domain = ? AND status = 'verified'"
  ).get(normalizedDomain)

  if (!claim) {
    return { error: 'No verified claim for this domain', status: 403 }
  }

  if (!tokensMatch(claim.verification_token, verification_token)) {
    return { error: 'Invalid verification token', status: 403 }
  }

  const service = db.prepare('SELECT * FROM services WHERE id = ?').get(serviceId)
  if (!service) {
    return { error: 'Service not found', status: 404 }
  }

  // Already deleted — idempotent
  if (service.provider_deleted === 1) {
    return { status: 200, data: { id: service.id, name: service.name, url: service.url, deleted: true } }
  }

  let serviceHostname
  try {
    serviceHostname = new URL(service.url).hostname
  } catch {
    return { error: 'Service URL is malformed', status: 500 }
  }

  if (serviceHostname !== normalizedDomain) {
    return { error: 'Service URL hostname does not match claimed domain', status: 403 }
  }

  db.prepare(
    "UPDATE services SET provider_deleted = 1, deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
  ).run(serviceId)
  deleteVecEmbedding(serviceId)
  if (service.protocol === 'x402') {
    suppressBazaarUrl(service.url, 'provider-deleted')
  }

  return { status: 200, data: { id: service.id, name: service.name, url: service.url, deleted: true } }
}

/**
 * Bulk soft-delete multiple service listings using domain verification credentials.
 * Max 25 IDs per request. Skips IDs that don't match the verified domain.
 */
export function bulkDeleteServices(serviceIds, { domain, verification_token }) {
  if (!domain || !verification_token) {
    return { error: 'domain and verification_token are required', status: 400 }
  }

  if (!Array.isArray(serviceIds) || serviceIds.length === 0) {
    return { error: 'service_ids must be a non-empty array', status: 400 }
  }

  if (serviceIds.length > 25) {
    return { error: 'Maximum 25 service IDs per bulk delete request', status: 400 }
  }

  const normalizedDomain = (typeof domain === 'string' ? domain : '').trim().toLowerCase()

  const claim = stmt('getVerifiedClaim',
    "SELECT * FROM domain_claims WHERE domain = ? AND status = 'verified'"
  ).get(normalizedDomain)

  if (!claim) {
    return { error: 'No verified claim for this domain', status: 403 }
  }

  if (!tokensMatch(claim.verification_token, verification_token)) {
    return { error: 'Invalid verification token', status: 403 }
  }

  const deleted = []
  const skipped = []
  const reasons = {}

  const bulkDelete = db.transaction(() => {
    for (const id of serviceIds) {
      const service = db.prepare('SELECT * FROM services WHERE id = ?').get(id)
      if (!service) {
        skipped.push(id)
        reasons[id] = 'not found'
        continue
      }

      if (service.provider_deleted === 1) {
        deleted.push(id)
        continue
      }

      let serviceHostname
      try {
        serviceHostname = new URL(service.url).hostname
      } catch {
        skipped.push(id)
        reasons[id] = 'malformed URL'
        continue
      }

      if (serviceHostname !== normalizedDomain) {
        skipped.push(id)
        reasons[id] = 'domain mismatch'
        continue
      }

      db.prepare(
        "UPDATE services SET provider_deleted = 1, deleted_at = datetime('now'), updated_at = datetime('now') WHERE id = ?"
      ).run(id)
      deleteVecEmbedding(id)
      if (service.protocol === 'x402') {
        suppressBazaarUrl(service.url, 'provider-deleted')
      }
      deleted.push(id)
    }
  })

  bulkDelete()

  return { status: 200, data: { deleted, skipped, reasons } }
}
