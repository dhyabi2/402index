/**
 * Tests for:
 *  1. Self-registration (registerUpsert) transitioning source='bazaar' -> 'self-registered'
 *     and clearing retirement / missing flags so bazaar-presence never auto-retires it.
 *  2. Bazaar suppression list:
 *     - DELETE /api/v1/admin/services/:id records URL in bazaar_suppressed_urls
 *     - pollBazaar() skips suppressed URLs
 *     - Verified-provider deleteService() suppresses x402 URLs; admin restore clears it
 *     - Explicit POST /api/v1/register clears suppression so legitimate re-registration works
 */

import { describe, it, before, after, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import dns from 'node:dns'
import express from 'express'
import db, { isBazaarUrlSuppressed, unsuppressBazaarUrl } from '../src/db.js'
import { registerUpsert } from '../src/services/service-registration.js'
import { deleteService } from '../src/services/domain-verify.js'
import adminRouter from '../src/routes/api/admin.js'
import registerRouter from '../src/routes/api/register.js'

const PREFIX = `bazaar-supp-test-${process.pid}`

function cleanup() {
  db.prepare(`DELETE FROM health_checks WHERE service_id IN (SELECT id FROM services WHERE hostname LIKE '${PREFIX}%')`).run()
  db.prepare(`DELETE FROM service_embeddings WHERE service_id IN (SELECT id FROM services WHERE hostname LIKE '${PREFIX}%')`).run()
  db.prepare(`DELETE FROM services WHERE hostname LIKE '${PREFIX}%'`).run()
  db.prepare(`DELETE FROM bazaar_suppressed_urls WHERE url LIKE 'https://${PREFIX}%'`).run()
  db.prepare(`DELETE FROM domain_claims WHERE domain LIKE '${PREFIX}%'`).run()
  db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass', 'bazaar_pass_id')").run()
  db.prepare('DELETE FROM bazaar_passes').run()
}

function makeBazaarItem(url) {
  return {
    resource: url,
    accepts: [{
      resource: url,
      maxAmountRequired: '10000',
      network: 'base',
      description: 'Suppression test endpoint',
    }],
  }
}

describe('registerUpsert transitions source=bazaar to self-registered and protects from bazaar-presence', () => {
  let originalFetch
  beforeEach(() => { originalFetch = globalThis.fetch; cleanup() })
  afterEach(() => { globalThis.fetch = originalFetch; cleanup() })

  it('flips active source=bazaar row to self-registered and prevents bazaar-presence retirement', async () => {
    const keepHost = `${PREFIX}-keep.example.com`
    const targetHost = `${PREFIX}-active-reg.example.com`
    const keepUrl = `https://${keepHost}/v1/keep`
    const targetUrl = `https://${targetHost}/v1/api`

    const serve = (items) => {
      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({ pagination: { total: items.length }, items }),
      })
    }

    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    serve([makeBazaarItem(keepUrl), makeBazaarItem(targetUrl)])
    await pollBazaar()

    let row = db.prepare('SELECT id, source, status, domain_verified FROM services WHERE url = ?').get(targetUrl)
    assert.equal(row.source, 'bazaar')
    assert.equal(row.status, 'active')
    assert.equal(row.domain_verified, 0)

    // Simulate one pass missing so upstream_missing_since gets stamped
    serve([makeBazaarItem(keepUrl)])
    await pollBazaar()
    row = db.prepare('SELECT upstream_missing_since FROM services WHERE url = ?').get(targetUrl)
    assert.ok(row.upstream_missing_since, 'should be marked missing while source=bazaar')

    // Provider explicitly self-registers the same URL
    const updated = registerUpsert().get({
      id: randomUUID(),
      name: 'Self-Registered Endpoint',
      description: 'Now owned by provider',
      url: targetUrl,
      protocol: 'x402',
      price_sats: null,
      price_usd: 0.01,
      payment_asset: 'USDC',
      payment_network: 'Base',
      category: 'tools',
      provider: 'Test Provider',
      contact_email: 'dev@example.com',
      http_method: 'GET',
      probe_body: null,
      hostname: targetHost,
    })

    assert.equal(updated.source, 'self-registered')
    assert.equal(updated.status, 'active', 'active status must be preserved')
    assert.equal(updated.upstream_missing_since, null, 'upstream_missing_since must be cleared')

    // Drop targetUrl from Bazaar for 8 complete passes — must NEVER be marked missing or retired
    for (let i = 0; i < 8; i++) {
      serve([makeBazaarItem(keepUrl)])
      await pollBazaar()
    }

    const after = db.prepare('SELECT source, status, upstream_missing_since, retired_batch FROM services WHERE url = ?').get(targetUrl)
    assert.equal(after.source, 'self-registered')
    assert.equal(after.status, 'active')
    assert.equal(after.upstream_missing_since, null)
    assert.equal(after.retired_batch, null)
  })

  it('flips retired source=bazaar row to self-registered and clears retirement metadata', () => {
    const host = `${PREFIX}-retired-reg.example.com`
    const url = `https://${host}/v1/retired`
    const id = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname, retired_batch, retired_at, upstream_missing_since)
      VALUES (?, 'Retired Bazaar Row', ?, 'x402', 'bazaar', 'retired', ?, 'auto-pass-12', datetime('now'), datetime('now', '-7 days'))
    `).run(id, url, host)

    const updated = registerUpsert().get({
      id: randomUUID(),
      name: 'Re-registered Endpoint',
      description: 'Back via self-registration',
      url,
      protocol: 'x402',
      price_sats: null,
      price_usd: 0.02,
      payment_asset: 'USDC',
      payment_network: 'Base',
      category: 'tools',
      provider: 'Provider',
      contact_email: 'dev@example.com',
      http_method: 'POST',
      probe_body: '{}',
      hostname: host,
    })

    assert.equal(updated.id, id)
    assert.equal(updated.source, 'self-registered')
    assert.equal(updated.status, 'pending')
    assert.equal(updated.retired_batch, null)
    assert.equal(updated.retired_at, null)
    assert.equal(updated.upstream_missing_since, null)
  })
})

describe('Bazaar suppression list — admin delete -> Bazaar skip -> self-register clears', () => {
  let server
  let baseUrl
  let originalFetch
  let dnsMock

  before(async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/v1', adminRouter)
    app.use('/api/v1', registerRouter)
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address()
        baseUrl = `http://127.0.0.1:${port}`
        resolve()
      })
    })
  })

  after(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  beforeEach(() => {
    originalFetch = globalThis.fetch
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
    cleanup()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    dnsMock.mock.restore()
    cleanup()
  })

  it('admin delete suppresses URL, Bazaar skips re-import, and POST /api/v1/register clears suppression', async () => {
    const host = `${PREFIX}-admin-del.example.com`
    const url = `https://${host}/v1/dead-template`
    const id = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname)
      VALUES (?, 'Dead Bazaar Row', ?, 'x402', 'bazaar', 'active', ?)
    `).run(id, url, host)

    // 1. Admin deletes the service
    const delRes = await originalFetch(`${baseUrl}/api/v1/admin/services/${id}`, { method: 'DELETE' })
    assert.equal(delRes.status, 200)
    const delJson = await delRes.json()
    assert.equal(delJson.deleted, true)
    assert.equal(delJson.suppressed, true)
    assert.equal(isBazaarUrlSuppressed(url), true)
    assert.equal(db.prepare('SELECT id FROM services WHERE id = ?').get(id), undefined)

    // 2. Bazaar poll encounters the same URL — must skip it
    globalThis.fetch = async (target, opts) => {
      if (String(target).startsWith('https://api.cdp.coinbase.com/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ pagination: { total: 1 }, items: [makeBazaarItem(url)] }),
        }
      }
      return originalFetch(target, opts)
    }

    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    const pollRes = await pollBazaar()
    assert.equal(pollRes.new, 0)
    assert.equal(pollRes.updated, 0)
    assert.equal(db.prepare('SELECT id FROM services WHERE url = ?').get(url), undefined, 'Bazaar must not re-import suppressed URL')

    // 3. Provider explicitly self-registers the URL via POST /api/v1/register — clears suppression
    const v1Body = JSON.stringify({
      x402Version: 1,
      accepts: [{
        scheme: 'exact',
        network: 'base',
        maxAmountRequired: '10000',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0xb5a05466712fd5bcdf2883f43cC6B1799428032d',
      }],
    })
    globalThis.fetch = async (target, opts) => {
      if (String(target) === url) {
        if (opts?.method === 'HEAD') {
          return { status: 405, ok: false, headers: { get: () => null }, text: async () => '' }
        }
        return {
          status: 402,
          ok: false,
          headers: { get: () => null },
          text: async () => v1Body,
        }
      }
      return originalFetch(target, opts)
    }

    const regRes = await originalFetch(`${baseUrl}/api/v1/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, name: 'Revived Endpoint', protocol: 'x402' }),
    })
    assert.equal(regRes.status, 201)
    assert.equal(isBazaarUrlSuppressed(url), false, 'explicit self-registration must clear Bazaar suppression')
    const revived = db.prepare('SELECT source, status FROM services WHERE url = ?').get(url)
    assert.equal(revived.source, 'self-registered')
  })

  it('verified provider deleteService suppresses x402 URL from Bazaar resurrection and admin restore clears it', async () => {
    const host = `${PREFIX}-prov-del.example.com`
    const url = `https://${host}/v1/owned`
    const rawToken = 'provider-secret-token-xyz'
    const hash = createHash('sha256').update(rawToken).digest('hex')
    db.prepare(`
      INSERT INTO domain_claims (id, domain, verification_token, token_hashed, status, expires_at, verified_at)
      VALUES (?, ?, ?, 1, 'verified', datetime('now', '+72 hours'), datetime('now'))
    `).run(randomUUID(), host, hash)

    const id = randomUUID()
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, hostname, domain_verified)
      VALUES (?, 'Owned x402', ?, 'x402', 'bazaar', 'active', ?, 1)
    `).run(id, url, host)

    const del = deleteService(id, { domain: host, verification_token: rawToken })
    assert.equal(del.status, 200)
    assert.equal(isBazaarUrlSuppressed(url), true)

    globalThis.fetch = async (target, opts) => {
      if (String(target).startsWith('https://api.cdp.coinbase.com/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ pagination: { total: 1 }, items: [makeBazaarItem(url)] }),
        }
      }
      return originalFetch(target, opts)
    }

    const { pollBazaar } = await import('../src/aggregators/bazaar.js')
    const pollRes = await pollBazaar()
    assert.equal(pollRes.new, 0)
    assert.equal(pollRes.updated, 0)
    assert.equal(db.prepare('SELECT provider_deleted FROM services WHERE id = ?').get(id).provider_deleted, 1)

    // Admin restore clears suppression
    const restoreRes = await originalFetch(`${baseUrl}/api/v1/admin/services/${id}/restore`, { method: 'POST' })
    assert.equal(restoreRes.status, 200)
    assert.equal(isBazaarUrlSuppressed(url), false)
    assert.equal(unsuppressBazaarUrl(url), false)
  })
})
