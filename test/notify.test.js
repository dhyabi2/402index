/**
 * Unit tests for the notification module.
 */

import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { sendRegistrationNotification, resetNotifyState, getNotifyState } from '../src/services/notify.js'

const mockService = {
  name: 'Test API',
  url: 'https://api.test.com/resource',
  protocol: 'L402',
  provider: 'Test Org',
  contact_email: 'test@test.com',
  category: 'test',
  status: 'pending',
}

describe('sendRegistrationNotification', () => {
  const originalKey = process.env.RESEND_API_KEY
  const originalEmail = process.env.NOTIFY_EMAIL
  const originalEnabled = process.env.NOTIFY_REGISTRATIONS_ENABLED
  const originalCooldown = process.env.NOTIFY_DOMAIN_COOLDOWN_MS
  let originalFetch

  beforeEach(() => {
    originalFetch = global.fetch
    resetNotifyState()
    delete process.env.NOTIFY_REGISTRATIONS_ENABLED
    delete process.env.NOTIFY_DOMAIN_COOLDOWN_MS
  })

  afterEach(() => {
    global.fetch = originalFetch
    resetNotifyState()
    if (originalKey !== undefined) {
      process.env.RESEND_API_KEY = originalKey
    } else {
      delete process.env.RESEND_API_KEY
    }
    if (originalEmail !== undefined) {
      process.env.NOTIFY_EMAIL = originalEmail
    } else {
      delete process.env.NOTIFY_EMAIL
    }
    if (originalEnabled !== undefined) {
      process.env.NOTIFY_REGISTRATIONS_ENABLED = originalEnabled
    } else {
      delete process.env.NOTIFY_REGISTRATIONS_ENABLED
    }
    if (originalCooldown !== undefined) {
      process.env.NOTIFY_DOMAIN_COOLDOWN_MS = originalCooldown
    } else {
      delete process.env.NOTIFY_DOMAIN_COOLDOWN_MS
    }
  })

  it('silently skips when RESEND_API_KEY is not set', async () => {
    delete process.env.RESEND_API_KEY
    let fetchCalled = false
    global.fetch = async () => { fetchCalled = true }
    await sendRegistrationNotification(mockService)
    assert.ok(!fetchCalled, 'fetch should not be called without API key')
  })

  it('calls Resend API when key is configured', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    process.env.NOTIFY_EMAIL = 'admin@test.com'
    let capturedUrl, capturedOpts
    global.fetch = async (url, opts) => {
      capturedUrl = url
      capturedOpts = opts
      return { ok: true, json: async () => ({ id: 'email-123' }) }
    }
    await sendRegistrationNotification(mockService)
    assert.equal(capturedUrl, 'https://api.resend.com/emails')
    assert.equal(capturedOpts.method, 'POST')
    const body = JSON.parse(capturedOpts.body)
    assert.equal(body.to, 'admin@test.com')
    assert.ok(body.subject.includes('Test API'))
    assert.ok(body.html.includes('Test API'))
    assert.ok(capturedOpts.headers['Authorization'].includes('test-key-123'))
  })

  it('does not throw on fetch failure', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    global.fetch = async () => { throw new Error('Network error') }
    // Should not throw
    await sendRegistrationNotification(mockService)
  })

  it('does not throw on non-ok response', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    global.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => 'Internal Server Error',
    })
    await sendRegistrationNotification(mockService)
  })

  it('escapes HTML in service fields', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    let capturedBody
    global.fetch = async (url, opts) => {
      capturedBody = JSON.parse(opts.body)
      return { ok: true }
    }
    await sendRegistrationNotification({
      ...mockService,
      name: '<script>alert("xss")</script>',
    })
    assert.ok(!capturedBody.html.includes('<script>'))
    assert.ok(capturedBody.html.includes('&lt;script&gt;'))
  })

  it('skips sending when NOTIFY_REGISTRATIONS_ENABLED is false', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    process.env.NOTIFY_REGISTRATIONS_ENABLED = 'false'
    let calls = 0
    global.fetch = async () => { calls++; return { ok: true } }
    await sendRegistrationNotification(mockService)
    assert.equal(calls, 0)
  })

  it('deduplicates burst registrations for the same domain within cooldown window', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    let calls = 0
    let fakeNow = 1_000_000
    global.fetch = async () => { calls++; return { ok: true } }

    await sendRegistrationNotification(mockService, { now: () => fakeNow })
    await sendRegistrationNotification({ ...mockService, url: 'https://api.test.com/other' }, { now: () => fakeNow + 1000 })
    assert.equal(calls, 1, 'second endpoint on same domain within cooldown should be skipped')

    // Different domain still sends
    await sendRegistrationNotification({ ...mockService, url: 'https://other.test.com/a' }, { now: () => fakeNow + 2000 })
    assert.equal(calls, 2)

    // Same domain after 1h cooldown sends again
    await sendRegistrationNotification(mockService, { now: () => fakeNow + 3600_001 })
    assert.equal(calls, 3)
  })

  it('enters 6h cooldown on Resend 429 monthly_quota_exceeded and skips subsequent calls', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    process.env.NOTIFY_DOMAIN_COOLDOWN_MS = '0'
    let calls = 0
    let fakeNow = 10_000_000
    global.fetch = async () => {
      calls++
      return {
        ok: false,
        status: 429,
        text: async () => '{"statusCode":429,"name":"monthly_quota_exceeded","message":"Monthly quota exceeded"}',
      }
    }

    await sendRegistrationNotification(mockService, { now: () => fakeNow })
    assert.equal(calls, 1)
    assert.equal(getNotifyState().quotaBlockedUntil, fakeNow + 6 * 60 * 60 * 1000)

    // Subsequent calls during cooldown do not hit fetch
    await sendRegistrationNotification({ ...mockService, url: 'https://b.test.com/x' }, { now: () => fakeNow + 60_000 })
    assert.equal(calls, 1)

    // After 6h cooldown expires, resumes
    global.fetch = async () => { calls++; return { ok: true } }
    await sendRegistrationNotification({ ...mockService, url: 'https://c.test.com/x' }, { now: () => fakeNow + 6 * 60 * 60 * 1000 + 1 })
    assert.equal(calls, 2)
  })

  it('enters 1h cooldown on non-monthly Resend 429', async () => {
    process.env.RESEND_API_KEY = 'test-key-123'
    process.env.NOTIFY_DOMAIN_COOLDOWN_MS = '0'
    let calls = 0
    let fakeNow = 20_000_000
    global.fetch = async () => {
      calls++
      return {
        ok: false,
        status: 429,
        text: async () => '{"statusCode":429,"name":"daily_quota_exceeded"}',
      }
    }

    await sendRegistrationNotification(mockService, { now: () => fakeNow })
    assert.equal(calls, 1)
    assert.equal(getNotifyState().quotaBlockedUntil, fakeNow + 60 * 60 * 1000)

    await sendRegistrationNotification(mockService, { now: () => fakeNow + 30 * 60 * 1000 })
    assert.equal(calls, 1)
  })
})
