/**
 * A JSON-RPC error: `{code, message, data?}`. A handler throws it to answer with that exact error;
 * the client rejects with it when the server answers with one.
 *
 * Written without parameter properties so Node's strip-only TypeScript mode can run it.
 */
export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}
