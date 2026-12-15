// Everything that depends on the (unversioned) Control D API contract lives here:
// the allowed routes, how requests are encoded, and how the response envelope is read.
import type { Config } from "./config.js";

export type Method = "GET" | "POST" | "PUT" | "DELETE";

const SEG = "[^/]+";
// Documented endpoints only (https://docs.controld.com/reference/*). Anything else is refused.
const ROUTES: Record<Method, RegExp[]> = {
  GET: [
    "/users",
    "/profiles",
    `/profiles/${SEG}/default`,
    `/profiles/${SEG}/filters`,
    `/profiles/${SEG}/filters/external`,
    `/profiles/${SEG}/services`,
    `/profiles/${SEG}/rules/${SEG}`,
    `/profiles/${SEG}/groups`,
    "/devices",
    "/services/categories",
    `/services/categories/${SEG}`,
  ].map((r) => new RegExp(`^${r}$`)),
  POST: [`/profiles/${SEG}/rules`].map((r) => new RegExp(`^${r}$`)),
  PUT: [
    `/profiles/${SEG}`,
    `/profiles/${SEG}/rules`,
    `/profiles/${SEG}/filters/filter/${SEG}`,
    `/profiles/${SEG}/services/${SEG}`,
  ].map((r) => new RegExp(`^${r}$`)),
  DELETE: [`/profiles/${SEG}/rules/${SEG}`].map((r) => new RegExp(`^${r}$`)),
};

const SEGMENT_RE = /^[A-Za-z0-9*_:.-]{1,253}$/;

/** Builds a path from a template like "/profiles/{}/rules/{}", validating and encoding each segment. */
export function buildPath(template: string, ...segments: (string | number)[]): string {
  let i = 0;
  const out = template.replace(/\{\}/g, () => {
    const raw = String(segments[i++] ?? "");
    if (!SEGMENT_RE.test(raw) || raw === "." || raw === "..") {
      throw new ControlDError(`Invalid path segment: ${JSON.stringify(raw.slice(0, 80))}`);
    }
    return encodeURIComponent(raw);
  });
  if (i !== segments.length) throw new ControlDError("Path segment count mismatch");
  return out;
}

export function isAllowedRoute(method: Method, path: string): boolean {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return false;
  if (/[?#\\]|:\/\/|%2f|%5c/i.test(path)) return false;
  return (ROUTES[method] ?? []).some((re) => re.test(path));
}

export class ControlDError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = "ControlDError";
  }
}

export type Body = Record<string, string | number | (string | number)[] | undefined>;

export function encodeForm(body: Body): URLSearchParams {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const item of v) form.append(k, String(item));
    else form.append(k, String(v));
  }
  return form;
}

export class ControlDClient {
  constructor(private config: Config, private fetchImpl: typeof fetch = globalThis.fetch) {}

  get canWrite(): boolean {
    return Boolean(this.config.writeToken);
  }

  get(path: string): Promise<any> {
    return this.request("GET", path);
  }

  mutate(method: Exclude<Method, "GET">, path: string, body?: Body): Promise<any> {
    return this.request(method, path, body);
  }

  /** Removes every configured token from a string. Used on anything that leaves this process. */
  redact(text: string): string {
    let out = text;
    for (const t of [this.config.readToken, this.config.writeToken]) {
      if (t) out = out.split(t).join("[redacted]");
    }
    return out;
  }

  private async request(method: Method, path: string, body?: Body): Promise<any> {
    if (!isAllowedRoute(method, path)) throw new ControlDError(`Path not allowed: ${method} ${path.slice(0, 100)}`);
    const token = method === "GET" ? this.config.readToken : this.config.writeToken;
    if (!token) throw new ControlDError("Write token not configured");

    const url = new URL(this.config.baseUrl + path);
    // Belt and braces: the token only ever goes to the configured API origin and path prefix.
    if (url.origin !== new URL(this.config.baseUrl).origin || !url.href.startsWith(this.config.baseUrl + "/")) {
      throw new ControlDError("Refusing to send request outside the configured API base URL");
    }

    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    if (this.config.orgId) headers["X-Force-Org-Id"] = this.config.orgId;
    let payload: URLSearchParams | undefined;
    if (body) {
      payload = encodeForm(body);
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, { method, headers, body: payload, redirect: "error" });
    } catch (err) {
      throw new ControlDError(this.redact(`Network error calling Control D: ${(err as Error)?.message ?? err}`));
    }

    let json: any;
    try {
      json = await res.json();
    } catch {
      throw new ControlDError(`Control D returned a non-JSON response (HTTP ${res.status})`, res.status);
    }
    // Envelope: { success: boolean, body?: ..., error?: { message, code } }
    if (!res.ok || json?.success === false) {
      const msg = typeof json?.error?.message === "string" ? json.error.message : `HTTP ${res.status}`;
      throw new ControlDError(this.redact(`Control D error: ${msg}`.slice(0, 500)), res.status);
    }
    return json?.body ?? json;
  }
}
