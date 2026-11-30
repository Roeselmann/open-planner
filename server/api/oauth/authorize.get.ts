import { isInstanceAdmin } from '~~/server/utils/access'
import { sessionActor } from '~~/server/utils/actor'
import { listAgents } from '~~/server/utils/db'
import { checkAuthorizationRequest, publicOrigin, type AuthorizationParams } from '~~/server/utils/oauth'

/**
 * What the consent screen needs to ask its question: which app, where it sends the person
 * afterwards, what it asked for — and, for an administrator, which agents it could connect as.
 *
 * Cookie-only like the rest of `/api/**`: the person deciding is the one signed in here.
 */
export default defineEventHandler((event) => {
  const actor = sessionActor(event)
  const origin = publicOrigin(event)
  const query = getQuery(event)
  const params: AuthorizationParams = {}
  for (const key of ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'scope', 'state', 'resource'] as const) {
    const value = query[key]
    if (typeof value === 'string') params[key] = value
  }

  const checked = checkAuthorizationRequest(params, origin)
  if (!checked.ok) return { ok: false as const, error: checked.error, description: checked.description, redirectTo: checked.redirectTo }

  const { client, redirectUri, requestedScopes } = checked.request
  const admin = isInstanceAdmin(actor.principal)
  return {
    ok: true as const,
    origin,
    client: {
      id: client.id,
      name: client.name,
      clientUri: client.clientUri,
      // The one thing a look-alike cannot fake: where the code is going to be sent.
      redirectHost: redirectTarget(redirectUri)
    },
    requestedScopes,
    agents: admin
      ? listAgents().filter(agent => agent.status === 'active').map(agent => ({ id: agent.id, name: agent.name, icon: agent.icon }))
      : []
  }
})

function redirectTarget(uri: string): string {
  const url = new URL(uri)
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.host : `${url.protocol}//`
}
