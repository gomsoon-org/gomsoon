/** Keep the menu six pixels off the button and eight off the viewport edge. */
export function menuPosition(button: Pick<DOMRect, "top" | "bottom">, height: number, viewport: number) {
  const above = button.top - 6;
  const below = button.bottom + 6;
  if (height <= above - 8 || above >= viewport - below) {
    return { bottom: viewport - above, maxHeight: Math.max(0, above - 8) };
  }
  return { top: below, maxHeight: Math.max(0, viewport - below - 8) };
}
