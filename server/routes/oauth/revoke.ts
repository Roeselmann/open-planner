import { authenticateClient, revokeConnection } from '~~/server/utils/oauth'
import { clientCredentials, oauthEndpoint, readOAuthBody, requireMethod } from '~~/server/utils/oauth-http'

/** RFC 7009. Answers 200 whether or not there was anything to revoke. */
export default oauthEndpoint(async (event) => {
  requireMethod(event, 'POST')
  const body = await readOAuthBody(event)
  const client = authenticateClient(clientCredentials(event, body))
  revokeConnection(client, body.token ?? '')
  return {}
})
