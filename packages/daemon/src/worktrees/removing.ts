export function isWithin(folder: string, parent: string): boolean {
  return folder === parent || folder.startsWith(`${parent}/`);
}

/** Archive locks cover descendants only when the folder itself can be removed. */
export class RemovingFolders {
  private readonly held = new Set<{ folder: string; recursive: boolean }>();
  private readonly tools = new Set<{ folder: string }>();

  beginTool(folder: string): () => void {
    if (this.has(folder)) throw new Error("This workspace is being archived");
    const entry = { folder };
    this.tools.add(entry);
    return () => void this.tools.delete(entry);
  }

  hasToolIn(folder: string): boolean {
    return [...this.tools].some((tool) => isWithin(tool.folder, folder));
  }

  hold(folder: string, recursive = true): () => void {
    const entry = { folder, recursive };
    this.held.add(entry);
    return () => void this.held.delete(entry);
  }

  has = (folder: string): boolean =>
    [...this.held].some(
      ({ folder: held, recursive }) => recursive ? isWithin(folder, held) : folder === held,
    );
}
