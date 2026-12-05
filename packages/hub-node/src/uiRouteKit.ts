// Shared bits for the UI read routes (uiP2iRoutes.ts, uiBomRoutes.ts).

export class RouteError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

const NUMERIC = new Set(["limit"]);

/** Query string to a plain object; `limit` as a number. Repeated keys are refused (400). */
export function queryOf(url: URL): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of url.searchParams) {
    if (key in out) throw new RouteError(400, "BAD_QUERY");
    if (NUMERIC.has(key)) {
      if (!/^\d{1,4}$/.test(value)) throw new RouteError(400, "BAD_QUERY");
      out[key] = Number(value);
    } else out[key] = value;
  }
  return out;
}
