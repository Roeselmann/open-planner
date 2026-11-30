import { authorizationServerMetadata, publicOrigin } from '~~/server/utils/oauth'
import { oauthEndpoint, requireMethod } from '~~/server/utils/oauth-http'

/**
 * Some MCP clients look here before `oauth-authorization-server`. There is no OpenID Connect
 * behind it — no id tokens, no userinfo — only the same OAuth metadata under the other name.
 */
export default oauthEndpoint((event) => {
  requireMethod(event, 'GET')
  return authorizationServerMetadata(publicOrigin(event))
})
