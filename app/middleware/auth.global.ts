/** Pages reachable before there is a session: signing in, and accepting an invitation. */
function isPublic(path: string) {
  return path === '/login' || path.startsWith('/invite/')
}

export default defineNuxtRouteMiddleware(async (to) => {
  const session = useUserSession()
  if (!session.ready.value) await session.fetch()
  if (to.path === '/login' && session.loggedIn.value) return navigateTo(safeReturnPath(to.query.redirect) ?? '/')
  if (!isPublic(to.path) && !session.loggedIn.value) {
    // Remembered so that signing in lands where the person was headed — which matters most
    // for an app's OAuth sign-in, where the consent screen is the whole point of the visit.
    const redirect = to.fullPath !== '/' ? to.fullPath : undefined
    return navigateTo({ path: '/login', query: redirect ? { redirect } : {} })
  }
})
