// @ts-check
/**
 * The "newc" archive the kernel unpacks over its initial RAM disk. Plain
 * JavaScript, so that the daemon and the desktop build script, which runs from
 * the sources, write it with the same code.
 */

/**
 * Entries are owned by root and carry fixed metadata, so that the same input
 * gives the same bytes on any machine.
 * @param {[name: string, body: Buffer, mode: number][]} entries
 * @returns {Buffer} the entries followed by the archive's end marker
 */
export function newcArchive(entries) {
  /** @param {number} size */
  const padding = (size) => Buffer.alloc((4 - size % 4) % 4);
  /** @type {typeof entries} */
  const all = [...entries, ["TRAILER!!!", Buffer.alloc(0), 0]];
  return Buffer.concat(all.flatMap(([name, body, mode]) => {
    const filename = Buffer.from(name + "\0");
    const fields = [1, mode, 0, 0, 1, 0, body.length, 0, 0, 0, 0, filename.length, 0];
    const header = Buffer.from("070701" + fields.map((value) => value.toString(16).padStart(8, "0")).join(""));
    return [header, filename, padding(header.length + filename.length), body, padding(body.length)];
  }));
}
