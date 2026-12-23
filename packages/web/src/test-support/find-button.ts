import { Children, isValidElement, type ReactElement, type ReactNode } from "react";

type ButtonElement = ReactElement<{
  onClick: () => void;
  disabled?: boolean;
  children?: ReactNode;
}>;

/** Finds a `<button>` by its text in the output of a component that uses no hooks. */
export function findButton(node: ReactNode, text: string): ButtonElement {
  const found = search(node, text);
  if (!found) throw new Error(`No button with the text "${text}"`);
  return found;
}

function search(node: ReactNode, text: string): ButtonElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = search(child as ReactNode, text);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  if (node.type === "button" && Children.toArray(node.props.children).join("") === text) {
    return node as ButtonElement;
  }
  return search(node.props.children, text);
}
