/**
 * Short label naming the apps a notification covers, for use in its title.
 * Titles are truncated to one line on the iOS lock screen, so three or more
 * apps collapse to the first name plus a count.
 */
export function formatAppLabel(appNames: string[]): string {
  const unique = Array.from(new Set(appNames));
  if (unique.length <= 2) return unique.join(" and ");
  return `${unique[0]} +${unique.length - 1} more`;
}
