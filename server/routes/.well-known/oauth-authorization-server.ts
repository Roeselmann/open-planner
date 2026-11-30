import { authorizationServerMetadata, publicOrigin } from '~~/server/utils/oauth'
import { oauthEndpoint, requireMethod } from '~~/server/utils/oauth-http'

/** RFC 8414. Where a client learns every other endpoint. */
export default oauthEndpoint((event) => {
  requireMethod(event, 'GET')
  return authorizationServerMetadata(publicOrigin(event))
})
