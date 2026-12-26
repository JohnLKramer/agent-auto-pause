// Does this Node strip TypeScript types by default, as main.ts needs? From 22.18 on 22.x, 23.6 on 23.x, and every 24+.
export function nodeOk(version) {
  const [major, minor] = version.split('.').map(Number)
  if (major === 22) return minor >= 18
  if (major === 23) return minor >= 6
  return major > 23
}
