import { protectedResourceMetadata, publicOrigin } from '~~/server/utils/oauth'
import { oauthEndpoint, requireMethod } from '~~/server/utils/oauth-http'

/** RFC 9728. The MCP endpoint's 401 points here; this names who issues tokens for it. */
export default oauthEndpoint((event) => {
  requireMethod(event, 'GET')
  return protectedResourceMetadata(publicOrigin(event), useRuntimeConfig(event).public.appName || 'Open Planner')
})
