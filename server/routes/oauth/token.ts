import { authenticateClient, exchangeCode, OAuthError, refreshConnection } from '~~/server/utils/oauth'
import { clientCredentials, oauthEndpoint, readOAuthBody, requireMethod } from '~~/server/utils/oauth-http'
import { writeAudit } from '~~/server/utils/audit'

/** RFC 6749 §3.2: the authorization code and refresh token grants, nothing else. */
export default oauthEndpoint(async (event) => {
  requireMethod(event, 'POST')
  const body = await readOAuthBody(event)
  const client = authenticateClient(clientCredentials(event, body))
  const ip = getRequestIP(event, { xForwardedFor: true }) ?? null

  try {
    if (body.grant_type === 'authorization_code') {
      return exchangeCode(client, {
        code: body.code ?? '',
        codeVerifier: body.code_verifier ?? '',
        redirectUri: body.redirect_uri || null,
        resource: body.resource || null
      })
    }
    if (body.grant_type === 'refresh_token') {
      return refreshConnection(client, { refreshToken: body.refresh_token ?? '', scope: body.scope || null })
    }
    throw new OAuthError('unsupported_grant_type', 'Only authorization_code and refresh_token are supported.')
  } catch (error) {
    // A refused grant leaves no other trace, and a run of them is somebody guessing.
    if (error instanceof OAuthError && error.error === 'invalid_grant') {
      writeAudit({ operation: 'oauth.token', targetType: 'oauth_client', targetId: client.id, result: 'denied', channel: 'api', ip })
    }
    throw error
  }
})
