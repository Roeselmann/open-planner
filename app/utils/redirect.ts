/**
 * A path to return to after signing in, or null when the value could send the browser off
 * this site. Only same-origin paths qualify: `//evil.example` and `/\evil.example` are read by
 * browsers as another host.
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/')) return null
  if (value.startsWith('//') || value.startsWith('/\\')) return null
  if (value.startsWith('/login')) return null
  return value
}
