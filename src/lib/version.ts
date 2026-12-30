export const stableVersion = /^(0|[1-9][0-9]{0,8})(\.(0|[1-9][0-9]{0,8})){2}$/

export function isNewerVersion(latest: string, current: string): boolean {
  if (!stableVersion.test(latest) || !stableVersion.test(current)) return false
  const a = latest.split('.').map(Number), b = current.split('.').map(Number)
  const first = a.findIndex((part, i) => part !== b[i])
  return first !== -1 && a[first] > b[first]
}
