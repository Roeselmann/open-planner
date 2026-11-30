import { registerClient, type RegistrationRequest } from '~~/server/utils/oauth'
import { oauthEndpoint, requireMethod } from '~~/server/utils/oauth-http'

/**
 * RFC 7591 dynamic client registration.
 *
 * Open on purpose: a connector meets this instance for the first time when somebody pastes its
 * URL, and has no other way to get a client id. Registering grants nothing — a client reaches
 * no data until a signed-in person approves it on the consent screen, which shows where it
 * will send them back to.
 */
export default oauthEndpoint(async (event) => {
  requireMethod(event, 'POST')
  const body = await readBody(event).catch(() => null)
  const registered = registerClient((body && typeof body === 'object' ? body : {}) as RegistrationRequest)
  setResponseStatus(event, 201)
  return registered
})
