/**
 * What this instance calls itself: Open Planner unless NUXT_PUBLIC_APP_NAME says otherwise.
 * Only the visible brand follows it; the API, MCP and docs keep the product's own name.
 */
export function useAppName(): string {
  const name = String(useRuntimeConfig().public.appName ?? '').trim()
  return name || 'Open Planner'
}
