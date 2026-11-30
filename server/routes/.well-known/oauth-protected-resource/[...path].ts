import { protectedResourceMetadata, publicOrigin } from '~~/server/utils/oauth'
import { oauthEndpoint, requireMethod } from '~~/server/utils/oauth-http'

/**
 * The path-suffixed form, `/.well-known/oauth-protected-resource/mcp`, which RFC 9728 §3.1
 * builds from the resource URL and which clients try first. There is one resource, so every
 * suffix describes it.
 */
export default oauthEndpoint((event) => {
  requireMethod(event, 'GET')
  return protectedResourceMetadata(publicOrigin(event), useRuntimeConfig(event).public.appName || 'Open Planner')
})
