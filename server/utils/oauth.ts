import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { getRequestURL, type H3Event } from 'h3'
import { atomically, findPrincipal, getDb } from './db'
import { hashToken, parseScopes, TOKEN_PREFIX, tokenScopes, type TokenRow, type TokenScope } from './token'

/**
 * OAuth 2.1 for agent connectors, shaped by what the MCP authorization spec asks of a server:
 *
 * - discovery through RFC 9728 (protected resource) and RFC 8414 (authorization server),
 * - dynamic client registration (RFC 7591), because a connector meets this instance for the
 *   first time when somebody pastes its URL and has no other way to get a client id,
 * - the authorization code grant with PKCE (S256 only) and nothing else,
 * - rotating refresh tokens, and revocation (RFC 7009).
 *
 * What a client ends up holding is an ordinary API token (`bgs_…`), so everything downstream —
 * the scope ceiling, board pinning, the audit trail, revocation in the UI — is the same code a
 * pasted token runs through. OAuth only changes how the token is obtained and that it renews.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60
/** Sliding: every refresh starts the window again, so only an idle connection runs out. */
export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60
export const CODE_TTL_SECONDS = 5 * 60
export const REFRESH_PREFIX = 'bgr'

/** Clients that registered but were never approved are swept after this long. */
const UNUSED_CLIENT_TTL_MS = 7 * 24 * 60 * 60 * 1000

export const clientAuthMethods = ['none', 'client_secret_post', 'client_secret_basic'] as const
export type ClientAuthMethod = typeof clientAuthMethods[number]

/** An error with the `error` code RFC 6749 §5.2 defines, rendered as its JSON body. */
export class OAuthError extends Error {
  constructor(readonly error: string, readonly description: string, readonly status = 400) {
    super(description)
  }

  toJSON() {
    return { error: this.error, error_description: this.description }
  }
}

/* ── where this instance lives ──────────────────────────────────────────── */

/**
 * The origin clients see. Issuer, endpoints and the resource identifier all hang off it, and a
 * client compares them byte for byte, so behind a TLS-terminating proxy it has to be the public
 * `https://` address rather than the `http://` one the server is spoken to on.
 *
 * `OPEN_PLANNER_PUBLIC_URL` pins it. Without it the forwarded headers are believed, which is no
 * worse than believing `Host`: either way the caller only ever describes the instance to itself.
 */
export function publicOrigin(event: H3Event): string {
  const configured = process.env.OPEN_PLANNER_PUBLIC_URL?.trim()
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {
      console.warn('[open-planner] OPEN_PLANNER_PUBLIC_URL is not a URL and was ignored.')
    }
  }
  return getRequestURL(event, { xForwardedHost: true, xForwardedProto: true }).origin
}

/** The resource identifiers a token from here is good for: the MCP endpoint and the REST API. */
export function resourcesOf(origin: string): string[] {
  return [`${origin}/mcp`, `${origin}/api/v1`, origin]
}

export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: [...clientAuthMethods],
    revocation_endpoint_auth_methods_supported: [...clientAuthMethods],
    scopes_supported: [...tokenScopes],
    authorization_response_iss_parameter_supported: true
  }
}

export function protectedResourceMetadata(origin: string, resourceName: string) {
  return {
    resource: `${origin}/mcp`,
    resource_name: resourceName,
    authorization_servers: [origin],
    scopes_supported: [...tokenScopes],
    bearer_methods_supported: ['header']
  }
}

/* ── clients ────────────────────────────────────────────────────────────── */

export interface OAuthClient {
  id: string
  name: string
  redirectUris: string[]
  authMethod: ClientAuthMethod
  clientUri: string | null
  createdAt: string
}

type ClientRow = {
  id: string; name: string; redirect_uris: string; auth_method: string
  secret_hash: string | null; client_uri: string | null; created_at: string
}

function toClient(row: ClientRow): OAuthClient {
  let redirectUris: string[] = []
  try {
    const parsed = JSON.parse(row.redirect_uris)
    if (Array.isArray(parsed)) redirectUris = parsed.filter((uri): uri is string => typeof uri === 'string')
  } catch { /* an unreadable list matches nothing */ }
  return {
    id: row.id,
    name: row.name,
    redirectUris,
    authMethod: (clientAuthMethods as readonly string[]).includes(row.auth_method) ? row.auth_method as ClientAuthMethod : 'none',
    clientUri: row.client_uri,
    createdAt: row.created_at
  }
}

export function findClient(id: string): OAuthClient | null {
  if (!id || id.length > 64) return null
  const row = getDb().prepare('SELECT * FROM oauth_clients WHERE id = ?').get(id) as ClientRow | undefined
  return row ? toClient(row) : null
}

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])

/** Schemes that run or reveal something in the browser rather than hand a code to an app. */
const refusedSchemes = new Set(['javascript', 'data', 'file', 'vbscript', 'blob', 'about', 'ftp', 'ws', 'wss', 'mailto', 'tel'])

/**
 * Why a redirect URI is unacceptable, or null when it is fine.
 *
 * https anywhere; plain http only on loopback, where a desktop client listens (RFC 8252 §7.3);
 * and a private-use scheme such as `cursor://` for a native app (§7.1).
 */
export function redirectUriProblem(uri: string): string | null {
  if (typeof uri !== 'string' || !uri || uri.length > 2000) return 'is missing or too long'
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return 'is not an absolute URL'
  }
  if (url.hash) return 'must not contain a fragment'
  const scheme = url.protocol.slice(0, -1).toLowerCase()
  if (scheme === 'https') return null
  if (scheme === 'http') return loopbackHosts.has(url.hostname) ? null : 'may only use http on localhost'
  if (refusedSchemes.has(scheme)) return `may not use the ${scheme}: scheme`
  return null
}

/**
 * Exact string comparison, with the one exception RFC 8252 §7.3 makes: on a loopback address
 * the port is picked when the client starts, so it may differ from the registered one.
 */
export function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true
  let a: URL, b: URL
  try {
    a = new URL(registered)
    b = new URL(presented)
  } catch {
    return false
  }
  if (a.protocol !== 'http:' || b.protocol !== 'http:') return false
  if (!loopbackHosts.has(a.hostname) || a.hostname !== b.hostname) return false
  return a.pathname === b.pathname && a.search === b.search
}

export interface RegistrationRequest {
  redirect_uris?: unknown
  client_name?: unknown
  client_uri?: unknown
  token_endpoint_auth_method?: unknown
  grant_types?: unknown
  response_types?: unknown
  scope?: unknown
}

/** RFC 7591. Anyone may register; nothing is reachable until a person approves the client. */
export function registerClient(request: RegistrationRequest) {
  const redirectUris = request.redirect_uris
  if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 10) {
    throw new OAuthError('invalid_redirect_uri', 'Register between one and ten redirect_uris.')
  }
  for (const uri of redirectUris) {
    const problem = redirectUriProblem(uri as string)
    if (problem) throw new OAuthError('invalid_redirect_uri', `The redirect URI ${String(uri).slice(0, 200)} ${problem}.`)
  }

  const method = request.token_endpoint_auth_method ?? 'none'
  if (!(clientAuthMethods as readonly unknown[]).includes(method)) {
    throw new OAuthError('invalid_client_metadata', `token_endpoint_auth_method must be one of ${clientAuthMethods.join(', ')}.`)
  }
  const grantTypes = request.grant_types ?? ['authorization_code', 'refresh_token']
  if (!Array.isArray(grantTypes) || grantTypes.some(type => type !== 'authorization_code' && type !== 'refresh_token')) {
    throw new OAuthError('invalid_client_metadata', 'Only the authorization_code and refresh_token grants are supported.')
  }
  const responseTypes = request.response_types ?? ['code']
  if (!Array.isArray(responseTypes) || responseTypes.some(type => type !== 'code')) {
    throw new OAuthError('invalid_client_metadata', 'Only the code response type is supported.')
  }

  const name = typeof request.client_name === 'string' && request.client_name.trim()
    ? request.client_name.trim().slice(0, 80)
    : 'Unnamed app'
  const clientUri = typeof request.client_uri === 'string' && /^https:\/\//i.test(request.client_uri)
    ? request.client_uri.slice(0, 500)
    : null

  pruneUnusedClients()

  const id = randomUUID()
  const createdAt = new Date()
  const secret = method === 'none' ? null : randomBytes(32).toString('base64url')
  getDb().prepare(`
    INSERT INTO oauth_clients (id, name, redirect_uris, auth_method, secret_hash, client_uri, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, name, JSON.stringify(redirectUris), method, secret ? hashToken(secret) : null, clientUri, createdAt.toISOString())

  return {
    client_id: id,
    client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_name: name,
    ...(clientUri ? { client_uri: clientUri } : {}),
    redirect_uris: redirectUris,
    token_endpoint_auth_method: method,
    grant_types: grantTypes,
    response_types: responseTypes
  }
}

/** Registration is open, so the table would otherwise grow with every abandoned attempt. */
export function pruneUnusedClients(now = Date.now()): number {
  const cutoff = new Date(now - UNUSED_CLIENT_TTL_MS).toISOString()
  const db = getDb()
  db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').run(new Date(now - 24 * 3_600_000).toISOString())
  return db.prepare(`
    DELETE FROM oauth_clients
    WHERE created_at < ?
      AND NOT EXISTS (SELECT 1 FROM api_tokens t WHERE t.oauth_client_id = oauth_clients.id)
      AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.client_id = oauth_clients.id)
  `).run(cutoff).changes
}

/**
 * Checks who is calling the token or revocation endpoint. A public client proves nothing here
 * — PKCE and the refresh secret are its proof — but one that registered with a secret has to
 * present it, by the method it registered.
 */
export function authenticateClient(credentials: { clientId: string; clientSecret: string | null; via: 'basic' | 'post' | 'none' }): OAuthClient {
  const row = credentials.clientId
    ? getDb().prepare('SELECT * FROM oauth_clients WHERE id = ?').get(credentials.clientId) as ClientRow | undefined
    : undefined
  if (!row) throw new OAuthError('invalid_client', 'Unknown client.', 401)
  const client = toClient(row)
  if (client.authMethod === 'none') return client

  const expectedVia = client.authMethod === 'client_secret_basic' ? 'basic' : 'post'
  if (credentials.via !== expectedVia || !credentials.clientSecret || !row.secret_hash) {
    throw new OAuthError('invalid_client', 'Client authentication failed.', 401)
  }
  if (!sameHash(row.secret_hash, hashToken(credentials.clientSecret))) {
    throw new OAuthError('invalid_client', 'Client authentication failed.', 401)
  }
  return client
}

/* ── the authorization request ──────────────────────────────────────────── */

export interface AuthorizationParams {
  response_type?: string
  client_id?: string
  redirect_uri?: string
  code_challenge?: string
  code_challenge_method?: string
  scope?: string
  state?: string
  resource?: string
}

export interface ValidAuthorization {
  client: OAuthClient
  redirectUri: string
  codeChallenge: string
  /** Empty when the client asked for nothing in particular. */
  requestedScopes: TokenScope[]
  state: string | null
  resource: string | null
}

/**
 * Two kinds of failure, kept apart as RFC 6749 §4.1.2.1 requires. An unknown client or a
 * redirect URI it never registered is shown to the person and goes nowhere — sending them on
 * would make this server an open redirector. Anything else is reported back to the client.
 */
export type AuthorizationCheck =
  | { ok: true; request: ValidAuthorization }
  | { ok: false; redirectTo: string; error: string; description: string }
  | { ok: false; redirectTo: null; error: string; description: string }

export function checkAuthorizationRequest(params: AuthorizationParams, origin: string): AuthorizationCheck {
  const client = findClient(String(params.client_id ?? ''))
  if (!client) return { ok: false, redirectTo: null, error: 'invalid_client', description: 'This app is not registered here. Start the connection again from the app.' }

  let redirectUri: string | null = null
  if (params.redirect_uri) {
    redirectUri = client.redirectUris.find(registered => redirectUriMatches(registered, params.redirect_uri!)) ? params.redirect_uri : null
  } else if (client.redirectUris.length === 1) {
    redirectUri = client.redirectUris[0]!
  }
  if (!redirectUri) return { ok: false, redirectTo: null, error: 'invalid_request', description: 'The app asked to be sent back to an address it never registered.' }

  const fail = (error: string, description: string): AuthorizationCheck =>
    ({ ok: false, redirectTo: errorRedirect(redirectUri!, error, description, params.state ?? null, origin), error, description })

  if (params.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.')
  if (!params.code_challenge) return fail('invalid_request', 'PKCE is required: send code_challenge with code_challenge_method=S256.')
  if (params.code_challenge_method !== 'S256') return fail('invalid_request', 'Only the S256 code_challenge_method is supported.')
  if (!/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) return fail('invalid_request', 'code_challenge is not a base64url SHA-256 digest.')

  const requested = (params.scope ?? '').split(' ').map(scope => scope.trim()).filter(Boolean)
  const unknown = requested.filter(scope => !(tokenScopes as readonly string[]).includes(scope))
  if (unknown.length) return fail('invalid_scope', `Unknown scope: ${unknown.join(', ')}. Supported: ${tokenScopes.join(', ')}.`)

  const resource = params.resource || null
  if (resource && !resourcesOf(origin).includes(resource.replace(/\/$/, ''))) {
    return fail('invalid_target', 'This server only issues tokens for its own MCP endpoint and API.')
  }

  return {
    ok: true,
    request: {
      client,
      redirectUri,
      codeChallenge: params.code_challenge,
      requestedScopes: [...new Set(requested)] as TokenScope[],
      state: params.state ?? null,
      resource
    }
  }
}

/** Where the person goes after deciding: back to the app, with RFC 9207's `iss` beside the result. */
export function successRedirect(redirectUri: string, code: string, state: string | null, origin: string): string {
  const url = new URL(redirectUri)
  url.searchParams.set('code', code)
  if (state !== null) url.searchParams.set('state', state)
  url.searchParams.set('iss', origin)
  return url.toString()
}

export function errorRedirect(redirectUri: string, error: string, description: string, state: string | null, origin: string): string {
  const url = new URL(redirectUri)
  url.searchParams.set('error', error)
  url.searchParams.set('error_description', description)
  if (state !== null) url.searchParams.set('state', state)
  url.searchParams.set('iss', origin)
  return url.toString()
}

export interface CodeGrant {
  clientId: string
  principalId: string
  /** The person who clicked Allow — the same as the principal unless an admin connected an agent. */
  createdBy: string
  redirectUri: string
  codeChallenge: string
  scopes: readonly TokenScope[]
  boardId: string | null
  agentLabel: string | null
  resource: string | null
}

export function createAuthorizationCode(grant: CodeGrant, now = Date.now()): string {
  const code = randomBytes(32).toString('base64url')
  getDb().prepare(`
    INSERT INTO oauth_codes (code_hash, client_id, principal_id, created_by, redirect_uri, code_challenge, scopes, board_id, agent_label, resource, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    hashToken(code), grant.clientId, grant.principalId, grant.createdBy, grant.redirectUri, grant.codeChallenge,
    JSON.stringify([...grant.scopes]), grant.boardId, grant.agentLabel, grant.resource,
    new Date(now).toISOString(), new Date(now + CODE_TTL_SECONDS * 1000).toISOString()
  )
  return code
}

/* ── the token endpoint ─────────────────────────────────────────────────── */

export interface TokenResponse {
  access_token: string
  token_type: 'Bearer'
  expires_in: number
  refresh_token: string
  scope: string
}

type CodeRow = {
  code_hash: string; client_id: string; principal_id: string; created_by: string
  redirect_uri: string; code_challenge: string; scopes: string; board_id: string | null
  agent_label: string | null; resource: string | null
  created_at: string; expires_at: string; used_at: string | null; token_id: string | null
}

export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false
  const digest = createHash('sha256').update(verifier).digest('base64url')
  return digest.length === challenge.length && timingSafeEqual(Buffer.from(digest), Buffer.from(challenge))
}

export function exchangeCode(client: OAuthClient, input: { code: string; codeVerifier: string; redirectUri: string | null; resource: string | null }, now = Date.now()): TokenResponse {
  const invalid = (description: string) => new OAuthError('invalid_grant', description)
  if (!input.code) throw new OAuthError('invalid_request', 'code is required.')
  if (!input.codeVerifier) throw new OAuthError('invalid_request', 'code_verifier is required.')

  const db = getDb()
  const codeHash = hashToken(input.code)
  const seen = db.prepare('SELECT used_at, token_id FROM oauth_codes WHERE code_hash = ?').get(codeHash) as Pick<CodeRow, 'used_at' | 'token_id'> | undefined
  if (seen?.used_at) {
    // A code presented twice was intercepted, or the client is confused. Either way the token
    // the first use produced can no longer be trusted (RFC 6749 §4.1.2). Outside the
    // transaction below, which the refusal would otherwise roll this back with.
    if (seen.token_id) db.prepare('UPDATE api_tokens SET revoked_at = ?, refresh_hash = NULL WHERE id = ? AND revoked_at IS NULL').run(new Date(now).toISOString(), seen.token_id)
    throw invalid('The authorization code has already been used.')
  }

  return atomically(() => {
    const row = db.prepare('SELECT * FROM oauth_codes WHERE code_hash = ? AND used_at IS NULL').get(codeHash) as CodeRow | undefined
    if (!row) throw invalid('The authorization code is not valid.')
    if (Date.parse(row.expires_at) <= now) throw invalid('The authorization code has expired.')
    if (row.client_id !== client.id) throw invalid('The authorization code was issued to another client.')
    if (input.redirectUri && input.redirectUri !== row.redirect_uri) throw invalid('redirect_uri does not match the authorization request.')
    if (input.resource && row.resource && input.resource.replace(/\/$/, '') !== row.resource.replace(/\/$/, '')) {
      throw new OAuthError('invalid_target', 'resource does not match the authorization request.')
    }
    if (!pkceMatches(input.codeVerifier, row.code_challenge)) throw invalid('code_verifier does not match the code_challenge.')

    const principal = findPrincipal(row.principal_id)
    if (!principal || principal.status !== 'active' || principal.anonymizedAt) throw invalid('The account is no longer active.')

    const scopes = parseScopes(row.scopes)
    if (!scopes.length) throw invalid('The authorization grants no scope.')

    const issued = issueConnection({
      clientId: client.id,
      name: client.name,
      principalId: row.principal_id,
      createdBy: row.created_by,
      agentLabel: row.agent_label,
      scopes,
      boardId: row.board_id
    }, now)
    db.prepare('UPDATE oauth_codes SET used_at = ?, token_id = ? WHERE code_hash = ?').run(new Date(now).toISOString(), issued.tokenId, row.code_hash)
    return issued.response
  })
}

function issueConnection(input: {
  clientId: string; name: string; principalId: string; createdBy: string
  agentLabel: string | null; scopes: readonly TokenScope[]; boardId: string | null
}, now: number): { tokenId: string; response: TokenResponse } {
  const id = randomUUID()
  const access = randomBytes(32).toString('base64url')
  const refresh = randomBytes(32).toString('base64url')
  getDb().prepare(`
    INSERT INTO api_tokens (id, principal_id, name, agent_label, token_hash, scopes, board_id, created_at, created_by, expires_at,
                            oauth_client_id, access_expires_at, refresh_hash, refresh_expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
  `).run(
    id, input.principalId, input.name, input.agentLabel, hashToken(access), JSON.stringify([...input.scopes]), input.boardId,
    new Date(now).toISOString(), input.createdBy, input.clientId,
    new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(), hashToken(refresh),
    new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString()
  )
  return { tokenId: id, response: tokenResponse(id, access, refresh, input.scopes) }
}

function tokenResponse(id: string, access: string, refresh: string, scopes: readonly TokenScope[]): TokenResponse {
  return {
    access_token: `${TOKEN_PREFIX}_${id}_${access}`,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: `${REFRESH_PREFIX}_${id}_${refresh}`,
    scope: scopes.join(' ')
  }
}

const refreshPattern = new RegExp(`^${REFRESH_PREFIX}_([0-9a-fA-F-]{36})_(.+)$`)
const accessPattern = new RegExp(`^${TOKEN_PREFIX}_([0-9a-fA-F-]{36})_(.+)$`)

/**
 * Trades a refresh token for a fresh pair. Both secrets rotate, so a refresh token works once:
 * a copy taken from the client's storage stops working the next time the client refreshes.
 */
export function refreshConnection(client: OAuthClient, input: { refreshToken: string; scope: string | null }, now = Date.now()): TokenResponse {
  const invalid = () => new OAuthError('invalid_grant', 'The refresh token is not valid.')
  const match = refreshPattern.exec((input.refreshToken ?? '').trim())
  if (!match) throw invalid()
  const [, id, secret] = match as unknown as [string, string, string]

  return atomically(() => {
    const db = getDb()
    const row = db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id) as TokenRow | undefined
    if (!row || !row.refresh_hash || row.revoked_at) throw invalid()
    if (!sameHash(row.refresh_hash, hashToken(secret))) throw invalid()
    if (row.oauth_client_id !== client.id) throw invalid()
    if (!row.refresh_expires_at || Date.parse(row.refresh_expires_at) <= now) throw invalid()

    const principal = findPrincipal(row.principal_id)
    if (!principal || principal.status !== 'active' || principal.anonymizedAt) throw invalid()

    let scopes = parseScopes(row.scopes)
    if (input.scope) {
      // A client may ask for less than it was granted, never for more (RFC 6749 §6).
      const asked = input.scope.split(' ').filter(Boolean)
      if (asked.some(scope => !scopes.includes(scope as TokenScope))) {
        throw new OAuthError('invalid_scope', 'A refresh cannot add scopes the person did not approve.')
      }
      scopes = asked as TokenScope[]
    }
    if (!scopes.length) throw invalid()

    const access = randomBytes(32).toString('base64url')
    const refresh = randomBytes(32).toString('base64url')
    db.prepare(`
      UPDATE api_tokens SET token_hash = ?, access_expires_at = ?, refresh_hash = ?, refresh_expires_at = ?, scopes = ?
      WHERE id = ?
    `).run(
      hashToken(access), new Date(now + ACCESS_TOKEN_TTL_SECONDS * 1000).toISOString(),
      hashToken(refresh), new Date(now + REFRESH_TOKEN_TTL_SECONDS * 1000).toISOString(),
      JSON.stringify(scopes), id
    )
    return tokenResponse(id, access, refresh, scopes)
  })
}

/**
 * RFC 7009. Either secret ends the whole connection. Anything that does not resolve to a
 * connection of this client is quietly ignored: the endpoint answers 200 regardless, so it
 * cannot be used to find out whether a token exists.
 */
export function revokeConnection(client: OAuthClient, token: string): boolean {
  const raw = (token ?? '').trim()
  const refresh = refreshPattern.exec(raw)
  const access = refresh ? null : accessPattern.exec(raw)
  const match = refresh ?? access
  if (!match) return false
  const [, id, secret] = match as unknown as [string, string, string]

  const row = getDb().prepare('SELECT * FROM api_tokens WHERE id = ?').get(id) as TokenRow | undefined
  if (!row || row.oauth_client_id !== client.id || row.revoked_at) return false
  const stored = refresh ? row.refresh_hash : row.token_hash
  if (!stored || !sameHash(stored, hashToken(secret))) return false
  return getDb().prepare('UPDATE api_tokens SET revoked_at = ?, refresh_hash = NULL WHERE id = ? AND revoked_at IS NULL')
    .run(new Date().toISOString(), id).changes > 0
}

function sameHash(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(actualHex, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
