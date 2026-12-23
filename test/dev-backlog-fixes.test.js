/**
 * Regression tests for recurring developer backlog root causes:
 *  1. Verified domains keep domain_verified=1 across Bazaar sync, registration, and boot sync
 *  2. Bazaar sync preserves verified owners' price_usd, payment_asset, payment_network
 *  3. Bazaar presence retirement exempts domain_verified=1 listings
 *  4. PATCH /api/v1/services/:id allows http_method edits
 *  5. Zero-downtime self-serve token rotation (/claim/rotate + /claim/rotate/verify)
 *  6. MPP bonus row pricing converts atomic base units using decimals
 *  7. probeEndpoint captures 402 response body even when PAYMENT-REQUIRED header is present
 *  8. Health checker substitutes :param/{param} templates using input_schema.pathParams
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import dns from 'node:dns'
import db, { syncVerifiedDomainFlags } from '../src/db.js'
import { editService, initiateRotation, verifyRotation } from '../src/services/domain-verify.js'
import { extractBonusPricing } from '../src/routes/api/register.js'
import { probeEndpoint } from '../src/services/probe-endpoint.js'
import { resolveProbeUrl } from '../src/health/checker.js'

const TEST_PREFIX = 'dev-backlog-test'

function seedVerifiedClaim(domain, rawToken = 'initial-secret-token-123456') {
  const hash = createHash('sha256').update(rawToken).digest('hex')
  db.prepare(`
    INSERT OR REPLACE INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at, verified_at)
    VALUES (?, ?, ?, 1, 'verified', datetime('now', '+72 hours'), datetime('now'))
  `).run(randomUUID(), domain, hash)
  return { rawToken, hash }
}

function cleanup() {
  db.prepare(`DELETE FROM services WHERE hostname LIKE '${TEST_PREFIX}%'`).run()
  db.prepare(`DELETE FROM domain_claims WHERE domain LIKE '${TEST_PREFIX}%'`).run()
  db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass', 'bazaar_pass_id')").run()
  db.prepare('DELETE FROM bazaar_passes').run()
}

describe('Bazaar sync + domain_verified + price protection + presence exemption', () => {
  let originalFetch
  beforeEach(() => { originalFetch = globalThis.fetch; cleanup() })
  afterEach(() => { globalThis.fetch = originalFetch; cleanup() })

  it('sets domain_verified=1 on new Bazaar inserts for already-verified domains and preserves verified prices', async () => {
    const host = `${TEST_PREFIX}-bazaar.example.com`
    const url = `https://${host}/v1/run/csv-repair`
    seedVerifiedClaim(host)

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        pagination: { total: 1 },
        items: [{
          resource: url,
          accepts: [{ resource: url, maxAmountRequired: '4000', network: 'base', description: 'CSV repair' }],
        }],
      }),
    })

    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    await pollBazaar()

    let row = db.prepare('SELECT domain_verified, price_usd, payment_asset, payment_network FROM services WHERE url = ?').get(url)
    assert.equal(row.domain_verified, 1, 'new Bazaar row on verified domain should get domain_verified=1')
    assert.equal(row.price_usd, 0.004)

    // Owner updates price via PATCH / DB, then Bazaar sends null price (missing accepts)
    db.prepare('UPDATE services SET price_usd = 0.025, payment_asset = ?, payment_network = ? WHERE url = ?')
      .run('USDC', 'Solana', url)

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        pagination: { total: 1 },
        items: [{ resource: url }],
      }),
    })

    await pollBazaar()
    row = db.prepare('SELECT domain_verified, price_usd, payment_asset, payment_network FROM services WHERE url = ?').get(url)
    assert.equal(row.domain_verified, 1)
    assert.equal(row.price_usd, 0.025, 'Bazaar null price must not overwrite verified owner price')
    assert.equal(row.payment_asset, 'USDC')
    assert.equal(row.payment_network, 'Solana')
  })

  it('preserves verified owner http_method across Bazaar polls declaring another method', async () => {
    const host = `${TEST_PREFIX}-method.example.com`
    const url = `https://${host}/route/paid`
    const { rawToken } = seedVerifiedClaim(host)

    const id = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, http_method, hostname, domain_verified)
      VALUES (?, 'Router Route', ?, 'x402', 'bazaar', 'active', 'GET', ?, 1)
    `).run(id, url, host)

    const patched = editService(id, { domain: host, verification_token: rawToken, http_method: 'POST' })
    assert.equal(patched.status, 200)
    assert.equal(patched.data.http_method, 'POST')

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        pagination: { total: 1 },
        items: [{
          resource: url,
          accepts: [{
            resource: url,
            maxAmountRequired: '10000',
            network: 'base',
            description: 'Router Route',
            outputSchema: { input: { type: 'http', method: 'GET' } },
          }],
        }],
      }),
    })

    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    await pollBazaar()

    const row = db.prepare('SELECT http_method, domain_verified FROM services WHERE id = ?').get(id)
    assert.equal(row.domain_verified, 1)
    assert.equal(row.http_method, 'POST', 'Bazaar poll must not overwrite verified owner http_method')
  })

  it('exempts domain_verified=1 rows from Bazaar presence retirement', async () => {
    const hostA = `${TEST_PREFIX}-keep.example.com`
    const hostB = `${TEST_PREFIX}-verified.example.com`
    const urlA = `https://${hostA}/v1/a`
    const urlB = `https://${hostB}/v1/b`
    seedVerifiedClaim(hostB)

    const serve = (items) => {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ pagination: { total: items.length }, items }),
      })
    }
    const item = (u) => ({ resource: u, accepts: [{ resource: u, maxAmountRequired: '10000', network: 'base', description: u }] })

    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    serve([item(urlA), item(urlB)])
    await pollBazaar()

    // Drop urlB from Bazaar for 8 complete passes
    for (let i = 0; i < 8; i++) {
      serve([item(urlA)])
      await pollBazaar()
    }

    const rowB = db.prepare('SELECT status, upstream_missing_since, domain_verified FROM services WHERE url = ?').get(urlB)
    assert.equal(rowB.domain_verified, 1)
    assert.equal(rowB.status, 'active', 'domain_verified=1 listing must never be auto-retired by Bazaar churn')
    assert.equal(rowB.upstream_missing_since, null)
  })
})

describe('syncVerifiedDomainFlags boot backfill', () => {
  beforeEach(cleanup)
  afterEach(cleanup)

  it('flags active dv=0 rows on verified domains and restores healthy auto-retired verified rows only', () => {
    const host = `${TEST_PREFIX}-sync.example.com`
    seedVerifiedClaim(host)

    const idActive = randomUUID()
    const idRetiredHealthy = randomUUID()
    const idRetiredDown = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, health_status, domain_verified, hostname, retired_batch)
      VALUES
        (?, 'Active Unflagged', ?, 'x402', 'bazaar', 'active', 'healthy', 0, ?, NULL),
        (?, 'Retired Healthy', ?, 'x402', 'bazaar', 'retired', 'healthy', 1, ?, 'auto-pass-5'),
        (?, 'Retired Down', ?, 'x402', 'bazaar', 'retired', 'down', 1, ?, 'auto-pass-5')
    `).run(
      idActive, `https://${host}/a`, host,
      idRetiredHealthy, `https://${host}/b`, host,
      idRetiredDown, `https://${host}/c`, host,
    )

    const res = syncVerifiedDomainFlags(db)
    assert.ok(res.flagged >= 1)
    assert.ok(res.restored >= 1)

    assert.equal(db.prepare('SELECT domain_verified FROM services WHERE id = ?').get(idActive).domain_verified, 1)
    const restored = db.prepare('SELECT status, retired_batch, domain_verified FROM services WHERE id = ?').get(idRetiredHealthy)
    assert.equal(restored.status, 'active')
    assert.equal(restored.retired_batch, null)
    assert.equal(restored.domain_verified, 1)

    const stillDown = db.prepare('SELECT status FROM services WHERE id = ?').get(idRetiredDown)
    assert.equal(stillDown.status, 'retired', 'down retired rows should stay retired')
  })
})

describe('editService http_method + zero-downtime token rotation', () => {
  let dnsMock
  beforeEach(() => {
    cleanup()
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
  })
  afterEach(() => {
    dnsMock.mock.restore()
    cleanup()
  })

  it('allows updating http_method via editService and validates allowed methods', () => {
    const host = `${TEST_PREFIX}-edit.example.com`
    const { rawToken } = seedVerifiedClaim(host)
    const id = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, http_method, hostname, domain_verified)
      VALUES (?, 'Method Test', ?, 'x402', 'bazaar', 'active', 'GET', ?, 1)
    `).run(id, `https://${host}/v1/places/next`, host)

    const bad = editService(id, { domain: host, verification_token: rawToken, http_method: 'TRACE' })
    assert.equal(bad.status, 400)

    const ok = editService(id, { domain: host, verification_token: rawToken, http_method: 'post' })
    assert.equal(ok.status, 200)
    assert.equal(ok.data.http_method, 'POST')
  })

  it('rotates a verified domain token without disrupting the existing token until verified via .well-known', async () => {
    const host = `${TEST_PREFIX}-rotate.example.com`
    const { rawToken: oldToken } = seedVerifiedClaim(host)
    const id = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname, domain_verified)
      VALUES (?, 'Rotate Test', ?, 'x402', 'bazaar', 'active', ?, 0)
    `).run(id, `https://${host}/api`, host)

    const init = initiateRotation(host)
    assert.equal(init.status, 200)
    const { verification_token: newToken, verification_hash: newHash } = init.data

    // Old token STILL works while rotation is unverified (no attacker DoS)
    const stillWorks = editService(id, { domain: host, verification_token: oldToken, name: 'Before Rotation' })
    assert.equal(stillWorks.status, 200)

    // New token does NOT work yet
    const premature = editService(id, { domain: host, verification_token: newToken, name: 'Too Early' })
    assert.equal(premature.status, 403)

    // Wrong hash at .well-known is rejected and preserves old token
    const badVerify = await verifyRotation(host, {
      fetchFn: async () => ({ status: 200, headers: new Map(), text: async () => '0'.repeat(64) }),
    })
    assert.equal(badVerify.status, 422)

    // Correct hash commits rotation and flips domain_verified=1
    const goodVerify = await verifyRotation(host, {
      fetchFn: async () => ({ status: 200, headers: new Map(), text: async () => `${newHash}\n` }),
    })
    assert.equal(goodVerify.status, 200)
    assert.equal(goodVerify.data.rotated, true)

    // Old token now rejected, new token works
    assert.equal(editService(id, { domain: host, verification_token: oldToken, name: 'Old Rejected' }).status, 403)
    const after = editService(id, { domain: host, verification_token: newToken, name: 'After Rotation' })
    assert.equal(after.status, 200)
    assert.equal(after.data.name, 'After Rotation')
    assert.equal(after.data.domain_verified, 1)
  })
})

describe('MPP extractBonusPricing atomic unit conversion', () => {
  it('converts atomic USDC Tempo amount (900000 -> 0.90 USD)', () => {
    const reqB64 = Buffer.from(JSON.stringify({
      amount: '900000',
      currency: '0x20c000000000000000000000b9537d11c60e8b50',
      methodDetails: { chainId: 4217 },
    })).toString('base64url')

    const pricing = extractBonusPricing({
      protocol: 'MPP',
      details: { method: 'tempo', request: reqB64 },
    })
    assert.equal(pricing.price_usd, 0.9)
    assert.equal(pricing.payment_asset, 'USDC')
    assert.equal(pricing.payment_network, 'Tempo')
  })

  it('preserves decimal USD amounts and returns null for dynamic pricing', () => {
    const decB64 = Buffer.from(JSON.stringify({ amount: '0.05', currency: 'usd' })).toString('base64url')
    const p1 = extractBonusPricing({ protocol: 'MPP', details: { method: 'stripe', request: decB64 } })
    assert.equal(p1.price_usd, 0.05)
    assert.equal(p1.payment_asset, 'USD')
    assert.equal(p1.payment_network, 'Stripe')

    const dynB64 = Buffer.from(JSON.stringify({ amount: '900000', dynamic: true })).toString('base64url')
    const p2 = extractBonusPricing({ protocol: 'MPP', details: { method: 'tempo', request: dynB64 } })
    assert.equal(p2.price_usd, null)
  })
})

describe('probeEndpoint V1 body fallback when non-standard PAYMENT-REQUIRED header is present', () => {
  let originalFetch
  let dnsMock
  beforeEach(() => {
    originalFetch = globalThis.fetch
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
    dnsMock.mock.restore()
  })

  it('reads 402 response body and detects x402 V1 even if PAYMENT-REQUIRED header lacks accepts', async () => {
    const nonStandardHeader = Buffer.from(JSON.stringify({
      asset: 'USDC', network: 'eip155:8453', amount: '0.99',
    })).toString('base64')
    const v1Body = JSON.stringify({
      x402Version: 1,
      accepts: [{
        scheme: 'exact',
        network: 'base',
        maxAmountRequired: '990000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0xb5a05466712fd5bcdf2883f43cC6B1799428032d',
      }],
    })

    globalThis.fetch = async () => ({
      status: 402,
      ok: false,
      headers: { get: (k) => k.toLowerCase() === 'payment-required' ? nonStandardHeader : null },
      text: async () => v1Body,
    })

    const res = await probeEndpoint('https://strumly.example.com/api/v1/ask', {
      protocol: 'x402',
      method: 'POST',
      body: '{"question":"test"}',
    })
    assert.equal(res.httpStatus, 402)
    assert.ok(res.responseBody, 'responseBody should be captured even when PAYMENT-REQUIRED header is present')
    const x402 = res.detection.find(d => d.protocol === 'x402')
    assert.ok(x402, 'x402 V1 body should be detected as fallback')
    assert.equal(x402.valid, true)
    assert.equal(x402.details.version, 1)
  })
})

describe('resolveProbeUrl for Bazaar template rows', () => {
  it('substitutes :param and {param} segments from input_schema.pathParams', () => {
    const schema = JSON.stringify({ method: 'GET', pathParams: { id: 'US', plan_id: 'plan 42' } })
    assert.equal(
      resolveProbeUrl('https://filingdelta.xyz/cpi/:id', schema),
      'https://filingdelta.xyz/cpi/US',
    )
    assert.equal(
      resolveProbeUrl('https://api.archibase.dev/api/v1/plans/{plan_id}/vector', schema),
      'https://api.archibase.dev/api/v1/plans/plan%2042/vector',
    )
    assert.equal(
      resolveProbeUrl('https://example.com/static/path', schema),
      'https://example.com/static/path',
    )
    assert.equal(
      resolveProbeUrl('https://filingdelta.xyz/cpi/:missing', schema),
      'https://filingdelta.xyz/cpi/:missing',
    )
  })
})
