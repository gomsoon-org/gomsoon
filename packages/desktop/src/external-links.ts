/**
 * The app's page gets no windows of its own for links: a web or mail address goes to the program
 * for it, and anything else goes nowhere.
 */
export function openOutside(
  { url }: { url: string },
  openExternal: (url: string) => Promise<void>,
): { action: "deny" } {
  if (/^(https?:\/\/|mailto:)/i.test(url)) void openExternal(url).catch(() => {});
  return { action: "deny" };
}
