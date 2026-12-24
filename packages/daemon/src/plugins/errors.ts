/** A refusal the user can act on, as opposed to a fault in the daemon. */
export class PluginError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 400,
  ) {
    super(message);
    this.name = "PluginError";
  }
}
