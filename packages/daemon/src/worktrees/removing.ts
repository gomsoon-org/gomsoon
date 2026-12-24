/** Folders on their way out. Nothing new may start in one, or under it, until it is released. */
export class RemovingFolders {
  private readonly held = new Set<{ folder: string }>();

  hold(folder: string): () => void {
    const entry = { folder };
    this.held.add(entry);
    return () => void this.held.delete(entry);
  }

  has = (folder: string): boolean =>
    [...this.held].some(
      ({ folder: held }) => folder === held || folder.startsWith(`${held}/`),
    );
}
