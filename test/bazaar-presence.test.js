// Bazaar churn (2026-10-27): the index held ~189k source=bazaar rows while the live Bazaar
// listing had ~85k. Each full pass now stamps the rows it lists; rows the listing has dropped
// are marked upstream-missing, and retired after 7 complete passes without them. Retirement is
// status='retired' (not provider_deleted, which purgeSoftDeleted hard-deletes after 30 days)
// and a relisted row comes back on its own.

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import db, { SQLITE_VEC_AVAILABLE, syncVecEmbedding, hasVecIndex } from '../src/db.js'
import { pruneRetiredVectors } from '../src/aggregators/bazaar-presence.js'
import { initiateClaim, deleteService, bulkDeleteServices } from '../src/services/domain-verify.js'

const P = 'https://bazaar-presence-test'
const item = (n) => ({ resource: `${P}-${n}.example.com/api`, accepts: [{ resource: `${P}-${n}.example.com/api`, maxAmountRequired: '10000', network: 'base', description: `Presence ${n}` }] })

let originalFetch
function serve(items, total = items.length) {
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ pagination: { total }, items }) })
}
async function poll() {
  const { pollBazaar } = await import('../src/aggregators/bazaar.js')
  await pollBazaar()
}
const row = (n) => db.prepare('SELECT status, bazaar_seen_pass, upstream_missing_since, retired_batch FROM services WHERE url = ?').get(`${P}-${n}.example.com/api`)
const cleanup = () => {
  const ids = db.prepare("SELECT id FROM services WHERE url LIKE 'https://bazaar-presence-test%'").pluck().all()
  if (hasVecIndex(db)) {
    const del = db.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?')
    for (const id of ids) del.run(id)
  }
  db.prepare("DELETE FROM services WHERE url LIKE 'https://bazaar-presence-test%'").run()
  db.prepare("DELETE FROM domain_claims WHERE domain LIKE 'bazaar-presence-test%'").run()
  db.prepare("DELETE FROM sync_state WHERE key IN ('bazaar_offset', 'bazaar_last_full_pass', 'bazaar_pass_id')").run()
  db.prepare('DELETE FROM bazaar_passes').run()
}

beforeEach(() => { originalFetch = globalThis.fetch; cleanup() })
afterEach(() => { globalThis.fetch = originalFetch; cleanup() })

describe('Bazaar presence tracking', () => {
  it('a full pass stamps listed rows, records the upstream total, and flags rows the listing dropped', async () => {
    serve([item(1), item(2), item(3)])
    await poll()
    const first = row(1).bazaar_seen_pass
    assert.ok(first, 'listed rows carry the pass id')
    const pass = db.prepare('SELECT * FROM bazaar_passes WHERE pass_id = ?').get(first)
    assert.equal(pass.upstream_total, 3)
    assert.equal(pass.seen, 3)
    assert.equal(pass.complete, 1)

    serve([item(1), item(2)])
    await poll()
    assert.equal(row(1).upstream_missing_since, null)
    assert.ok(row(3).upstream_missing_since, 'row 3 is no longer listed')
    assert.equal(row(3).status, 'active', 'missing is a bucket, not yet retirement')
  })

  it('retires a row after 7 complete passes without it, and a relisted row comes back', async () => {
    serve([item(1), item(2)])
    await poll()
    for (let i = 0; i < 6; i++) { serve([item(1)]); await poll() }
    assert.equal(row(2).status, 'active', 'six passes are not enough')
    serve([item(1)]); await poll()
    assert.equal(row(2).status, 'retired')
    assert.match(row(2).retired_batch, /^auto-pass-\d+$/)

    serve([item(1), item(2)]); await poll()
    assert.equal(row(2).status, 'active', 'relisting restores the row')
    assert.equal(row(2).retired_batch, null)
    assert.equal(row(2).upstream_missing_since, null)
  })

  it('a pass that saw under 90% of the upstream total does not count toward retirement', async () => {
    serve([item(1), item(2)])
    await poll()
    for (let i = 0; i < 8; i++) { serve([item(1)], 50); await poll() }
    assert.equal(row(2).status, 'active')
    const counted = db.prepare('SELECT COUNT(*) c FROM bazaar_passes WHERE complete = 1').get().c
    assert.equal(counted, 1)
  })
})

describe('/api/v1/health reports the drift', () => {
  it('exposes the last upstream total, the missing bucket and the retired count', async () => {
    const { startServer, stopServer } = await import('./helpers/server.js')
    const base = await startServer()
    try {
      serve([item(1), item(2)]); await poll()
      serve([item(1)]); await poll()
      db.prepare("UPDATE services SET status = 'retired', retired_batch = 'test' WHERE url = ?").run(`${P}-1.example.com/api`)
      const h = await (await originalFetch(`${base}/api/v1/health`)).json()
      assert.equal(h.bazaar.upstream_total, 1)
      assert.ok(h.bazaar.upstream_missing >= 1)
      assert.ok(h.excluded_retired >= 1)
    } finally {
      await stopServer()
    }
  })
})

describe('Vector cleanup on retirement, soft-delete, and rejection', () => {
  const dummyBlob = () => Buffer.from(new Float32Array(1536).fill(0.01).buffer)
  const hasVec = (id) => db.prepare('SELECT COUNT(*) AS c FROM vec_service_embeddings WHERE service_id = ?').get(id).c > 0

  it('pruneRetiredVectors is a safe no-op when vec_service_embeddings does not exist', () => {
    const mem = new Database(':memory:')
    mem.exec('CREATE TABLE services (id TEXT PRIMARY KEY, retired_batch TEXT)')
    mem.prepare("INSERT INTO services (id, retired_batch) VALUES ('s1', 'auto-pass-1')").run()
    assert.equal(pruneRetiredVectors(mem, 'auto-pass-1'), 0)
    mem.close()
  })

  it('completePass prunes vec_service_embeddings rows for retired Bazaar services and keeps active ones', async (t) => {
    if (!SQLITE_VEC_AVAILABLE || !hasVecIndex(db)) return t.skip('sqlite-vec unavailable')

    serve([item(1), item(2)])
    await poll()
    const id1 = db.prepare('SELECT id FROM services WHERE url = ?').pluck().get(`${P}-1.example.com/api`)
    const id2 = db.prepare('SELECT id FROM services WHERE url = ?').pluck().get(`${P}-2.example.com/api`)
    syncVecEmbedding(id1, dummyBlob())
    syncVecEmbedding(id2, dummyBlob())
    assert.equal(hasVec(id1), true)
    assert.equal(hasVec(id2), true)

    // 7 complete passes without item(2) triggers retirement + vector pruning
    for (let i = 0; i < 7; i++) { serve([item(1)]); await poll() }
    assert.equal(row(2).status, 'retired')
    assert.equal(hasVec(id2), false, 'retired row vector should be pruned')
    assert.equal(hasVec(id1), true, 'active row vector must remain intact')
  })

  it('provider single and bulk soft-delete remove vectors from vec_service_embeddings', async (t) => {
    if (!SQLITE_VEC_AVAILABLE || !hasVecIndex(db)) return t.skip('sqlite-vec unavailable')

    const domain = 'bazaar-presence-test-del.example.com'
    const claim = initiateClaim(domain)
    assert.equal(claim.status, 201)
    const token = claim.data.verification_token
    db.prepare("UPDATE domain_claims SET status = 'verified', verified_at = datetime('now') WHERE domain = ?").run(domain)

    const idA = 'bp-vec-del-a'
    const idB = 'bp-vec-del-b'
    const ins = db.prepare(`INSERT INTO services (id, name, url, protocol, status, source, hostname) VALUES (?, ?, ?, 'x402', 'active', 'self-registered', ?)`)
    ins.run(idA, 'A', `https://${domain}/a`, domain)
    ins.run(idB, 'B', `https://${domain}/b`, domain)
    syncVecEmbedding(idA, dummyBlob())
    syncVecEmbedding(idB, dummyBlob())
    assert.equal(hasVec(idA), true)
    assert.equal(hasVec(idB), true)

    const single = deleteService(idA, { domain, verification_token: token })
    assert.equal(single.status, 200)
    assert.equal(hasVec(idA), false, 'single soft-delete should remove vector')

    const bulk = bulkDeleteServices([idB], { domain, verification_token: token })
    assert.equal(bulk.status, 200)
    assert.equal(hasVec(idB), false, 'bulk soft-delete should remove vector')
  })

  it('POST /api/v1/admin/reject/:id removes the rejected service vector', async (t) => {
    if (!SQLITE_VEC_AVAILABLE || !hasVecIndex(db)) return t.skip('sqlite-vec unavailable')

    const id = 'bp-vec-reject-1'
    db.prepare(`INSERT INTO services (id, name, url, protocol, status, source, hostname) VALUES (?, ?, ?, 'x402', 'pending', 'self-registered', ?)`).run(
      id, 'Pending Test', `${P}-reject.example.com/api`, 'bazaar-presence-test-reject.example.com'
    )
    syncVecEmbedding(id, dummyBlob())
    assert.equal(hasVec(id), true)

    const { startServer, stopServer } = await import('./helpers/server.js')
    const base = await startServer()
    try {
      const res = await originalFetch(`${base}/api/v1/admin/reject/${id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.ADMIN_SECRET}` },
      })
      assert.equal(res.status, 200)
      assert.equal(hasVec(id), false, 'admin reject should remove vector')
    } finally {
      await stopServer()
    }
  })

  it('pollMPP stale sweep removes vectors for swept endpoints', async (t) => {
    if (!SQLITE_VEC_AVAILABLE || !hasVecIndex(db)) return t.skip('sqlite-vec unavailable')

    const { pollMPP } = await import('../src/aggregators/mpp.js')
    const idKeep = 'bp-mpp-keep'
    const idStale = 'bp-mpp-stale'
    const urlKeep = 'https://bazaar-presence-test-mpp.example.com/keep'
    const urlStale = 'https://bazaar-presence-test-mpp.example.com/stale'
    const ins = db.prepare(`INSERT INTO services (id, name, url, protocol, status, source, hostname) VALUES (?, ?, ?, 'MPP', 'active', 'mpp', 'bazaar-presence-test-mpp.example.com')`)
    ins.run(idKeep, 'Keep', urlKeep)
    ins.run(idStale, 'Stale', urlStale)
    syncVecEmbedding(idKeep, dummyBlob())
    syncVecEmbedding(idStale, dummyBlob())

    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        services: [{
          id: 'svc-keep',
          name: 'Keep Svc',
          url: 'https://bazaar-presence-test-mpp.example.com',
          endpoints: [{ path: '/keep', method: 'GET', payment: { amount: '1000', currency: 'USD', method: 'stripe' } }],
        }],
      }),
    })

    const res = await pollMPP()
    assert.ok(res.swept >= 1)
    assert.equal(hasVec(idStale), false, 'swept MPP row vector should be pruned')
    assert.equal(hasVec(idKeep), true, 'active MPP row vector must remain intact')
  })
})
