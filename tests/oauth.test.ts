import { beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The OAuth flow from registration to revocation, driven through the functions the routes are
 * thin wrappers around. What matters is what a client ends up holding: an ordinary API token
 * that resolves to the right actor, renews by rotation, and stops working when it should.
 */
describe('OAuth for agent connectors', () => {
  let db: typeof import('../server/utils/db')
  let token: typeof import('../server/utils/token')
  let oauth: typeof import('../server/utils/oauth')
  let actorModule: typeof import('../server/utils/actor')
  let ops: typeof import('../server/operations')

  const origin = 'https://planner.example.com'
  const redirectUri = 'https://claude.ai/api/mcp/auth_callback'
  let ownerId = ''
  let memberId = ''
  let agentId = ''
  let boardId = ''

  const verifier = () => randomBytes(32).toString('base64url')
  const challengeOf = (value: string) => createHash('sha256').update(value).digest('base64url')

  const register = (overrides: Record<string, unknown> = {}) =>
    oauth.registerClient({ client_name: 'Claude', redirect_uris: [redirectUri], ...overrides })

  /** Approves as `who` through the real consent operation, and returns the code and verifier. */
  const approve = async (clientId: string, options: { who?: string; principalId?: string; scopes?: string[]; boardId?: string | null; state?: string; resource?: string } = {}) => {
    const codeVerifier = verifier()
    const result = await ops.run(ops.oauthApprove, actorModule.actorFor(db.findUser(options.who ?? ownerId)!), {
      request: {
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: challengeOf(codeVerifier),
        code_challenge_method: 'S256',
        state: options.state ?? 'xyz',
        ...(options.resource ? { resource: options.resource } : {})
      },
      origin,
      principalId: options.principalId,
      scopes: options.scopes ?? ['read', 'write'],
      boardId: options.boardId ?? null
    }) as { redirectTo: string }
    const url = new URL(result.redirectTo)
    return { url, code: url.searchParams.get('code') ?? '', codeVerifier }
  }

  const statusOf = (run: () => unknown) => {
    try {
      run()
      return 'ok'
    } catch (error) {
      return (error as { error?: string }).error ?? 'thrown'
    }
  }

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), 'open-planner-oauth-'))
    process.env.DATABASE_PATH = join(directory, 'open-planner.sqlite')
    process.env.ATTACHMENTS_PATH = join(directory, 'attachments')
    process.env.OPEN_PLANNER_SECRET_KEY = randomBytes(32).toString('base64')
    process.env.APP_PASSWORD_HASH = 'scrypt$abc$def'
    process.env.APP_ADMIN_EMAIL = 'owner@example.com'
    process.env.APP_ADMIN_FIRST_NAME = 'Grace'
    process.env.APP_ADMIN_LAST_NAME = 'Hopper'

    db = await import('../server/utils/db')
    token = await import('../server/utils/token')
    oauth = await import('../server/utils/oauth')
    actorModule = await import('../server/utils/actor')
    ops = await import('../server/operations')

    ownerId = db.listUsers()[0]!.id
    memberId = db.createUser({ email: 'member@example.com', firstName: 'Ada', lastName: 'L', role: 'member' }).id
    db.updateUser(memberId, { status: 'active' })
    agentId = db.createServiceIdentity('Hermes', '').id
    boardId = db.listBoards()[0]!.id
  })

  describe('discovery', () => {
    it('describes the MCP endpoint as a resource issued for by this origin', () => {
      const resource = oauth.protectedResourceMetadata(origin, 'Open Planner')
      expect(resource.resource).toBe(`${origin}/mcp`)
      expect(resource.authorization_servers).toEqual([origin])

      const server = oauth.authorizationServerMetadata(origin)
      expect(server.issuer).toBe(origin)
      expect(server.code_challenge_methods_supported).toEqual(['S256'])
      expect(server.registration_endpoint).toBe(`${origin}/oauth/register`)
      expect(server.scopes_supported).toEqual(['read', 'write', 'admin'])
    })
  })

  describe('registration', () => {
    it('registers a public client by default and a confidential one on request', () => {
      const open = register()
      expect(open.token_endpoint_auth_method).toBe('none')
      expect('client_secret' in open).toBe(false)

      const confidential = register({ token_endpoint_auth_method: 'client_secret_basic' })
      expect(confidential.client_secret).toBeTruthy()
      expect(statusOf(() => oauth.authenticateClient({ clientId: confidential.client_id, clientSecret: confidential.client_secret!, via: 'basic' }))).toBe('ok')
      expect(statusOf(() => oauth.authenticateClient({ clientId: confidential.client_id, clientSecret: 'wrong', via: 'basic' }))).toBe('invalid_client')
      expect(statusOf(() => oauth.authenticateClient({ clientId: confidential.client_id, clientSecret: null, via: 'none' }))).toBe('invalid_client')
    })

    it('refuses redirect URIs that could leak a code', () => {
      for (const bad of ['http://evil.example/cb', 'javascript:alert(1)', 'https://claude.ai/cb#frag', 'not a url']) {
        expect(statusOf(() => register({ redirect_uris: [bad] }))).toBe('invalid_redirect_uri')
      }
      expect(statusOf(() => register({ redirect_uris: [] }))).toBe('invalid_redirect_uri')
      // Loopback for desktop clients, and a private-use scheme for native apps.
      expect(statusOf(() => register({ redirect_uris: ['http://127.0.0.1:33418/callback', 'cursor://anysphere.cursor-mcp/oauth/callback'] }))).toBe('ok')
    })

    it('lets a loopback redirect change its port and nothing else', () => {
      expect(oauth.redirectUriMatches('http://127.0.0.1:1000/cb', 'http://127.0.0.1:2000/cb')).toBe(true)
      expect(oauth.redirectUriMatches('http://127.0.0.1:1000/cb', 'http://127.0.0.1:2000/other')).toBe(false)
      expect(oauth.redirectUriMatches('https://claude.ai/cb', 'https://claude.ai/cb?x=1')).toBe(false)
    })
  })

  describe('the authorization request', () => {
    it('never redirects to an address the client did not register', () => {
      const client = register()
      const checked = oauth.checkAuthorizationRequest({
        response_type: 'code', client_id: client.client_id, redirect_uri: 'https://evil.example/cb',
        code_challenge: challengeOf(verifier()), code_challenge_method: 'S256'
      }, origin)
      expect(checked.ok).toBe(false)
      expect(checked.ok === false && checked.redirectTo).toBeNull()
    })

    it('sends other problems back to the client, with its state', () => {
      const client = register()
      const checked = oauth.checkAuthorizationRequest({ response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, state: 's1' }, origin)
      expect(checked.ok).toBe(false)
      const url = new URL((checked as { redirectTo: string }).redirectTo)
      expect(url.origin + url.pathname).toBe(redirectUri)
      expect(url.searchParams.get('error')).toBe('invalid_request')
      expect(url.searchParams.get('state')).toBe('s1')
    })

    it('insists on S256 and on a resource of this server', () => {
      const client = register()
      const base = { response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, code_challenge: challengeOf(verifier()) }
      const plain = oauth.checkAuthorizationRequest({ ...base, code_challenge_method: 'plain' }, origin)
      expect(plain.ok).toBe(false)
      const foreign = oauth.checkAuthorizationRequest({ ...base, code_challenge_method: 'S256', resource: 'https://other.example/mcp' }, origin)
      expect(foreign.ok === false && foreign.error).toBe('invalid_target')
      const ours = oauth.checkAuthorizationRequest({ ...base, code_challenge_method: 'S256', resource: `${origin}/mcp` }, origin)
      expect(ours.ok).toBe(true)
    })
  })

  describe('the code grant', () => {
    it('yields an API token that acts for the person, as the app, within the approved ceiling', async () => {
      const client = register()
      const { url, code, codeVerifier } = await approve(client.client_id, { boardId, state: 'abc' })
      expect(url.searchParams.get('state')).toBe('abc')
      expect(url.searchParams.get('iss')).toBe(origin)

      const issued = oauth.exchangeCode(oauth.findClient(client.client_id)!, { code, codeVerifier, redirectUri, resource: `${origin}/mcp` })
      expect(issued.token_type).toBe('Bearer')
      expect(issued.scope).toBe('read write')
      expect(issued.access_token.startsWith('bgs_')).toBe(true)
      expect(issued.refresh_token.startsWith('bgr_')).toBe(true)

      const actor = token.resolveToken(issued.access_token, 'mcp')!
      expect(actor.principalId).toBe(ownerId)
      expect(actor.agentId).toBe('Claude')
      expect(actor.scopes).toEqual(['read', 'write'])
      expect(actor.boardScope).toBe(boardId)

      const listed = token.listApiTokens(ownerId).find(entry => entry.id === actor.tokenId)!
      expect(listed.oauthClient).toEqual({ id: client.client_id, name: 'Claude' })
    })

    it('refuses a wrong verifier, another client, and a second use — which also revokes the first', async () => {
      const client = register()
      const other = register()
      const { code, codeVerifier } = await approve(client.client_id)
      const found = oauth.findClient(client.client_id)!

      expect(statusOf(() => oauth.exchangeCode(found, { code, codeVerifier: verifier(), redirectUri, resource: null }))).toBe('invalid_grant')
      expect(statusOf(() => oauth.exchangeCode(oauth.findClient(other.client_id)!, { code, codeVerifier, redirectUri, resource: null }))).toBe('invalid_grant')

      const issued = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null })
      expect(token.resolveToken(issued.access_token, 'mcp')).not.toBeNull()
      expect(statusOf(() => oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null }))).toBe('invalid_grant')
      expect(token.resolveToken(issued.access_token, 'mcp')).toBeNull()
    })

    it('lets a code lapse after a few minutes', async () => {
      const client = register()
      const { code, codeVerifier } = await approve(client.client_id)
      const later = Date.now() + (oauth.CODE_TTL_SECONDS + 1) * 1000
      expect(statusOf(() => oauth.exchangeCode(oauth.findClient(client.client_id)!, { code, codeVerifier, redirectUri, resource: null }, later))).toBe('invalid_grant')
    })
  })

  describe('refreshing', () => {
    it('rotates both secrets, keeps one row, and lets the old pair die', async () => {
      const client = register()
      const found = oauth.findClient(client.client_id)!
      const { code, codeVerifier } = await approve(client.client_id)
      const first = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null })
      const second = oauth.refreshConnection(found, { refreshToken: first.refresh_token, scope: null })

      expect(second.access_token).not.toBe(first.access_token)
      expect(token.resolveToken(first.access_token, 'mcp')).toBeNull()
      expect(token.resolveToken(second.access_token, 'mcp')!.tokenId).toBe(token.resolveToken(second.access_token, 'mcp')!.tokenId)
      expect(statusOf(() => oauth.refreshConnection(found, { refreshToken: first.refresh_token, scope: null }))).toBe('invalid_grant')

      const ids = token.listApiTokens(ownerId).filter(entry => entry.oauthClient?.id === client.client_id)
      expect(ids).toHaveLength(1)
    })

    it('may narrow the scope but never widen it', async () => {
      const client = register()
      const found = oauth.findClient(client.client_id)!
      const { code, codeVerifier } = await approve(client.client_id, { scopes: ['read', 'write'] })
      const first = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null })
      expect(statusOf(() => oauth.refreshConnection(found, { refreshToken: first.refresh_token, scope: 'read write admin' }))).toBe('invalid_scope')
      const narrowed = oauth.refreshConnection(found, { refreshToken: first.refresh_token, scope: 'read' })
      expect(narrowed.scope).toBe('read')
    })

    it('stops an expired access token while the refresh still works', async () => {
      const client = register()
      const found = oauth.findClient(client.client_id)!
      const { code, codeVerifier } = await approve(client.client_id)
      const past = Date.now() - (oauth.ACCESS_TOKEN_TTL_SECONDS + 60) * 1000
      const issued = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null }, past)
      expect(token.resolveToken(issued.access_token, 'mcp')).toBeNull()
      const renewed = oauth.refreshConnection(found, { refreshToken: issued.refresh_token, scope: null })
      expect(token.resolveToken(renewed.access_token, 'mcp')).not.toBeNull()
    })
  })

  describe('ending a connection', () => {
    it('ends with revocation by the client, by either secret', async () => {
      const client = register()
      const found = oauth.findClient(client.client_id)!
      const { code, codeVerifier } = await approve(client.client_id)
      const issued = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null })

      // Another client cannot revoke it.
      expect(oauth.revokeConnection(oauth.findClient(register().client_id)!, issued.refresh_token)).toBe(false)
      expect(oauth.revokeConnection(found, issued.refresh_token)).toBe(true)
      expect(token.resolveToken(issued.access_token, 'mcp')).toBeNull()
      expect(statusOf(() => oauth.refreshConnection(found, { refreshToken: issued.refresh_token, scope: null }))).toBe('invalid_grant')
    })

    it('ends when the person disconnects it in the UI', async () => {
      const client = register()
      const found = oauth.findClient(client.client_id)!
      const { code, codeVerifier } = await approve(client.client_id)
      const issued = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null })
      const tokenId = token.resolveToken(issued.access_token, 'mcp')!.tokenId!

      await ops.run(ops.tokenRevoke, actorModule.actorFor(db.findUser(ownerId)!), { tokenId })
      expect(token.resolveToken(issued.access_token, 'mcp')).toBeNull()
      expect(statusOf(() => oauth.refreshConnection(found, { refreshToken: issued.refresh_token, scope: null }))).toBe('invalid_grant')
    })

    it('ends when the account is disabled', async () => {
      const client = register()
      const found = oauth.findClient(client.client_id)!
      const { code, codeVerifier } = await approve(client.client_id, { who: memberId })
      const issued = oauth.exchangeCode(found, { code, codeVerifier, redirectUri, resource: null })
      db.updateUser(memberId, { status: 'disabled' })
      try {
        expect(token.resolveToken(issued.access_token, 'mcp')).toBeNull()
        expect(statusOf(() => oauth.refreshConnection(found, { refreshToken: issued.refresh_token, scope: null }))).toBe('invalid_grant')
      } finally {
        db.updateUser(memberId, { status: 'active' })
      }
    })
  })

  describe('who may approve what', () => {
    it('lets an administrator connect an app as an agent, and nobody else', async () => {
      const client = register()
      const { code, codeVerifier } = await approve(client.client_id, { principalId: agentId })
      const issued = oauth.exchangeCode(oauth.findClient(client.client_id)!, { code, codeVerifier, redirectUri, resource: null })
      expect(token.resolveToken(issued.access_token, 'mcp')!.principalId).toBe(agentId)

      await expect(approve(client.client_id, { who: memberId, principalId: agentId })).rejects.toMatchObject({ statusCode: 403 })
    })

    it('cannot be approved with a token', async () => {
      const client = register()
      const minted = token.createApiToken({ principalId: ownerId, name: 't', scopes: ['admin'] })
      const tokenActor = token.resolveToken(minted.token, 'api')!
      await expect(ops.run(ops.oauthApprove, tokenActor, {
        request: { response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri, code_challenge: challengeOf(verifier()), code_challenge_method: 'S256' },
        origin,
        scopes: ['read']
      })).rejects.toMatchObject({ statusCode: 403 })
    })
  })

  it('sweeps clients nobody ever approved', () => {
    const client = register()
    const swept = oauth.pruneUnusedClients(Date.now() + 8 * 24 * 3_600_000)
    expect(swept).toBeGreaterThan(0)
    expect(oauth.findClient(client.client_id)).toBeNull()
  })
})
