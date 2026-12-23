/** Parses a saved file, saying which one when it is damaged. */
export function parseJsonFile(raw: string, filePath: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${(error as Error).message}`);
  }
}
