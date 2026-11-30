import { createError, defineEventHandler, getRequestHeader, getRequestIP, readBody, setHeader, setResponseHeaders, setResponseStatus, type H3Event } from 'h3'
import { checkRateLimit } from './rate-limit'
import { OAuthError } from './oauth'

/**
 * The plumbing every public OAuth endpoint shares.
 *
 * CORS is open because a browser-based MCP client (the MCP Inspector, a web IDE) runs these
 * calls from its own origin, and none of them rides a cookie: the credential is always in the
 * request itself. Responses are never cached (RFC 6749 §5.1). Errors come back as the JSON
 * body the spec defines rather than h3's own shape, which no OAuth client would understand.
 *
 * Rate-limited per address, since there is no credential yet to key the limit on.
 */
export function oauthEndpoint<T>(handler: (event: H3Event) => T | Promise<T>) {
  return defineEventHandler(async (event) => {
    setResponseHeaders(event, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
      'Access-Control-Max-Age': '86400',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache'
    })
    if (event.method === 'OPTIONS') {
      setResponseStatus(event, 204)
      return null
    }

    const limit = checkRateLimit(`oauth:${getRequestIP(event, { xForwardedFor: true }) ?? 'unknown'}`)
    if (!limit.allowed) {
      setHeader(event, 'Retry-After', limit.retryAfter)
      setResponseStatus(event, 429)
      return { error: 'slow_down', error_description: 'Too many requests. Slow down and try again.' }
    }

    try {
      return await handler(event)
    } catch (error) {
      if (error instanceof OAuthError) {
        setResponseStatus(event, error.status)
        if (error.status === 401) setHeader(event, 'WWW-Authenticate', 'Basic realm="oauth"')
        return error.toJSON()
      }
      throw error
    }
  })
}

/** Form-encoded per the spec; JSON tolerated, because some clients send it anyway. */
export async function readOAuthBody(event: H3Event): Promise<Record<string, string>> {
  const body = await readBody(event).catch(() => null)
  if (!body || typeof body !== 'object') return {}
  const flat: Record<string, string> = {}
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (typeof value === 'string') flat[key] = value
    else if (typeof value === 'number') flat[key] = String(value)
  }
  return flat
}

/** RFC 6749 §2.3.1: Basic with form-urlencoded parts, or the two fields in the body. */
export function clientCredentials(event: H3Event, body: Record<string, string>) {
  const header = getRequestHeader(event, 'authorization') || ''
  if (header.toLowerCase().startsWith('basic ')) {
    let decoded = ''
    try {
      decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8')
    } catch {
      throw new OAuthError('invalid_client', 'Malformed Basic credentials.', 401)
    }
    const colon = decoded.indexOf(':')
    if (colon < 0) throw new OAuthError('invalid_client', 'Malformed Basic credentials.', 401)
    try {
      return {
        clientId: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, ' ')),
        clientSecret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, ' ')),
        via: 'basic' as const
      }
    } catch {
      throw new OAuthError('invalid_client', 'Malformed Basic credentials.', 401)
    }
  }
  if (body.client_secret) return { clientId: body.client_id ?? '', clientSecret: body.client_secret, via: 'post' as const }
  return { clientId: body.client_id ?? '', clientSecret: null, via: 'none' as const }
}

export function requireMethod(event: H3Event, method: 'GET' | 'POST') {
  if (event.method !== method) throw createError({ statusCode: 405, statusMessage: 'Method not allowed.' })
}
