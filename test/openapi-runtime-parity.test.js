import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import db from '../src/db.js'
import { captureSnapshot } from '../src/services/daily-snapshot.js'
import { resetProvider } from '../src/services/l402-provider.js'
import { apiDocsPage } from '../src/views/api-docs.js'

let startServer, stopServer, API
let brokenGatewayStub, brokenGatewayUrl
let originalEnv

function sortedKeys(obj) {
  return Object.keys(obj).sort()
}

function seedServices() {
  const insert = db.prepare(`
    INSERT INTO services (
      id, name, url, protocol, category, source,
      health_status, status, is_template, is_demo, provider_deleted,
      reliability_score, latency_p50_ms, x402_payment_valid
    ) VALUES (
      @id, @name, @url, @protocol, @category, @source,
      @health_status, 'active', 0, 0, 0,
      @reliability_score, @latency_p50_ms, @x402_payment_valid
    )
  `)

  const fixtures = [
    // Category "parity-gap": 3 endpoints, 1 healthy -> triggers gap + protocol_gap (skipped since gap) + failing (2 down)
    { id: 'parity-1', name: 'Gap 1', url: 'https://alpha.example/1', protocol: 'x402', category: 'parity-gap', source: 'bazaar', health_status: 'healthy', reliability_score: 90, latency_p50_ms: 120, x402_payment_valid: 1 },
    { id: 'parity-2', name: 'Gap 2', url: 'https://beta.example/2', protocol: 'x402', category: 'parity-gap', source: 'bazaar', health_status: 'down', reliability_score: 20, latency_p50_ms: 400, x402_payment_valid: 1 },
    { id: 'parity-3', name: 'Gap 3', url: 'https://gamma.example/3', protocol: 'x402', category: 'parity-gap', source: 'bazaar', health_status: 'down', reliability_score: 10, latency_p50_ms: 500, x402_payment_valid: 0 },
    // Category "parity-proto": 3 healthy x402 endpoints from 2 hosts -> triggers protocol_gap (missing L402)
    { id: 'parity-4', name: 'Proto 1', url: 'https://delta.example/1', protocol: 'x402', category: 'parity-proto', source: 'bazaar', health_status: 'healthy', reliability_score: 95, latency_p50_ms: 110, x402_payment_valid: 1 },
    { id: 'parity-5', name: 'Proto 2', url: 'https://epsilon.example/2', protocol: 'x402', category: 'parity-proto', source: 'bazaar', health_status: 'healthy', reliability_score: 92, latency_p50_ms: 140, x402_payment_valid: 1 },
    { id: 'parity-6', name: 'Proto 3', url: 'https://epsilon.example/3', protocol: 'x402', category: 'parity-proto', source: 'bazaar', health_status: 'healthy', reliability_score: 88, latency_p50_ms: 160, x402_payment_valid: 1 },
    // Category "parity-single": 3 healthy endpoints all on one host (both L402 & x402) -> triggers single_provider
    { id: 'parity-7', name: 'Single 1', url: 'https://solo.example/1', protocol: 'L402', category: 'parity-single', source: 'satring', health_status: 'healthy', reliability_score: 96, latency_p50_ms: 95, x402_payment_valid: null },
    { id: 'parity-8', name: 'Single 2', url: 'https://solo.example/2', protocol: 'x402', category: 'parity-single', source: 'bazaar', health_status: 'healthy', reliability_score: 94, latency_p50_ms: 105, x402_payment_valid: 1 },
    { id: 'parity-9', name: 'Single 3', url: 'https://solo.example/3', protocol: 'MPP', category: 'parity-single', source: 'mpp', health_status: 'healthy', reliability_score: 91, latency_p50_ms: 130, x402_payment_valid: null },
  ]

  for (const row of fixtures) insert.run(row)
}

function startBrokenGatewayStub() {
  return new Promise((resolve) => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Failed to create challenge' }))
    })
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` })
    })
  })
}

describe('OpenAPI runtime schema parity', () => {
  let spec

  before(async () => {
    originalEnv = { ...process.env }
    seedServices()
    captureSnapshot(db)

    const stub = await startBrokenGatewayStub()
    brokenGatewayStub = stub.srv
    brokenGatewayUrl = stub.url

    const srv = await import('./helpers/server.js')
    startServer = srv.startServer
    stopServer = srv.stopServer
    API = await startServer()

    const specRes = await fetch(`${API}/api/v1/openapi.json`)
    assert.equal(specRes.status, 200)
    spec = await specRes.json()
  })

  after(async () => {
    process.env = originalEnv
    resetProvider()
    await stopServer()
    await new Promise(r => brokenGatewayStub.close(r))
  })

  it('GET /api/v1/opportunities runtime payload matches OpenAPI Opportunity schema', async () => {
    const res = await fetch(`${API}/api/v1/opportunities`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v1/opportunities'].get
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.opportunities.length >= 4, `Expected >=4 opportunities, got ${body.opportunities.length}`)
    const types = new Set(body.opportunities.map(o => o.type))
    for (const expectedType of ['gap', 'protocol_gap', 'single_provider', 'failing']) {
      assert.ok(types.has(expectedType), `Expected opportunity type "${expectedType}" in ${[...types].join(', ')}`)
    }

    const itemSchema = spec.components.schemas.Opportunity
    const declaredKeys = sortedKeys(itemSchema.properties)
    for (const item of body.opportunities) {
      assert.deepEqual(
        sortedKeys(item),
        declaredKeys,
        `Opportunity (${item.type}) keys drifted from OpenAPI schema`,
      )
      assert.deepEqual(
        sortedKeys(item.protocol_coverage),
        sortedKeys(itemSchema.properties.protocol_coverage.properties),
        'Opportunity.protocol_coverage keys drifted from OpenAPI schema',
      )
    }

    // Query param and 503 warmup response
    const paramNames = (pathSpec.parameters || []).map(p => p.name)
    assert.ok(paramNames.includes('protocol'), '/api/v1/opportunities should document protocol query param')
    assert.ok(pathSpec.responses['503'], '/api/v1/opportunities should document 503 warmup response')
  })

  it('GET /api/v1/stats/snapshots runtime payload matches OpenAPI DailySnapshot schema', async () => {
    const res = await fetch(`${API}/api/v1/stats/snapshots`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const pathSpec = spec.paths['/api/v1/stats/snapshots'].get
    const envelopeProps = pathSpec.responses['200'].content['application/json'].schema.properties
    assert.deepEqual(sortedKeys(body), sortedKeys(envelopeProps))

    assert.ok(body.snapshots.length >= 1, 'Expected at least 1 snapshot row')
    const snapshotSchema = spec.components.schemas.DailySnapshot
    assert.deepEqual(
      sortedKeys(body.snapshots[0]),
      sortedKeys(snapshotSchema.properties),
      'DailySnapshot runtime keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/health runtime payload matches OpenAPI 200 schema', async () => {
    const res = await fetch(`${API}/api/v1/health`)
    assert.equal(res.status, 200)
    const body = await res.json()

    const healthSchema = spec.paths['/api/v1/health'].get.responses['200'].content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(healthSchema.properties),
      '/api/v1/health top-level keys drifted from OpenAPI schema',
    )

    assert.ok(Object.keys(body.by_protocol).length > 0, 'Expected populated by_protocol breakdown')
    const protoItemProps = healthSchema.properties.by_protocol.additionalProperties.properties
    for (const [proto, stats] of Object.entries(body.by_protocol)) {
      assert.deepEqual(
        sortedKeys(stats),
        sortedKeys(protoItemProps),
        `/api/v1/health by_protocol.${proto} keys drifted from OpenAPI schema`,
      )
    }

    assert.deepEqual(
      sortedKeys(body.bazaar),
      sortedKeys(healthSchema.properties.bazaar.properties),
      '/api/v1/health bazaar keys drifted from OpenAPI schema',
    )

    assert.deepEqual(
      sortedKeys(body.query_embedding_cache),
      sortedKeys(healthSchema.properties.query_embedding_cache.properties),
      '/api/v1/health query_embedding_cache keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/export.csv 503 response matches OpenAPI 503 schema when gateway is unavailable', async () => {
    process.env.L402_ENABLED = 'true'
    process.env.L402_GATEWAY = 'partner'
    process.env.PARTNER_GATEWAY_URL = brokenGatewayUrl
    process.env.PARTNER_GATEWAY_API_KEY = 'test-key'
    resetProvider()

    const res = await fetch(`${API}/api/v1/export.csv`)
    assert.equal(res.status, 503)
    const body = await res.json()

    const resp503 = spec.paths['/api/v1/export.csv'].get.responses['503']
    assert.ok(resp503, '/api/v1/export.csv must document 503 response')
    assert.ok(resp503.headers?.['Retry-After'], '503 response should document Retry-After header')
    const schema503 = resp503.content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(schema503.properties),
      '/api/v1/export.csv 503 keys drifted from OpenAPI schema',
    )
  })

  it('GET /api/v1/export.csv 402 challenge response matches OpenAPI 402 schema', async () => {
    process.env.L402_ENABLED = 'true'
    process.env.L402_GATEWAY = 'mock'
    delete process.env.NODE_ENV
    resetProvider()

    const res = await fetch(`${API}/api/v1/export.csv`)
    assert.equal(res.status, 402)
    const body = await res.json()

    const schema402 = spec.paths['/api/v1/export.csv'].get.responses['402'].content['application/json'].schema
    assert.deepEqual(
      sortedKeys(body),
      sortedKeys(schema402.properties),
      '/api/v1/export.csv 402 keys drifted from OpenAPI schema',
    )
  })

  it('api-docs page documents 503 on /api/v1/export.csv and omits stale ?l402=require guidance', () => {
    const html = apiDocsPage()
    const exportIdx = html.indexOf('/api/v1/export.csv')
    assert.ok(exportIdx !== -1, 'export.csv section missing from api-docs')
    const endIdx = html.indexOf('<h2>Distribution</h2>', exportIdx)
    assert.ok(endIdx !== -1, 'expected Distribution heading after export.csv section')
    const section = html.slice(exportIdx, endIdx)
    assert.ok(section.includes('<code>503</code>'), 'api-docs export.csv section should document 503')
    assert.ok(section.includes('l402_gateway_unavailable'), 'api-docs export.csv section should mention l402_gateway_unavailable')
    assert.ok(!section.includes('?l402=require'), 'api-docs export.csv section must not point to ?l402=require')
  })
})
