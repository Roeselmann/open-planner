import { run, oauthApprove } from '~~/server/operations'
import { sessionActor } from '~~/server/utils/actor'
import { checkAuthorizationRequest, errorRedirect, publicOrigin } from '~~/server/utils/oauth'

/**
 * The consent screen's answer. Either way the reply is where to send the browser next: back to
 * the app with a code, or back to it with `access_denied`.
 */
export default defineEventHandler(async (event) => {
  const actor = sessionActor(event)
  const origin = publicOrigin(event)
  const body = (await readBody(event).catch(() => null)) ?? {}
  const request = typeof body.request === 'object' && body.request ? body.request : {}

  if (body.decision !== 'allow') {
    const checked = checkAuthorizationRequest(request, origin)
    if (checked.ok) {
      return { redirectTo: errorRedirect(checked.request.redirectUri, 'access_denied', 'The person declined to connect this app.', checked.request.state, origin) }
    }
    if (checked.redirectTo) return { redirectTo: checked.redirectTo }
    throw createError({ statusCode: 400, statusMessage: checked.description })
  }

  return run(oauthApprove, actor, {
    request,
    origin,
    principalId: body.principalId || undefined,
    scopes: body.scopes,
    boardId: body.boardId || null,
    agentLabel: body.agentLabel ?? null
  })
})
