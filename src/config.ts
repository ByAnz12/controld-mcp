export interface Config {
  readToken: string;
  writeToken?: string;
  baseUrl: string;
  orgId?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const readToken = env.CONTROLD_API_TOKEN_READ?.trim();
  if (!readToken) throw new Error("CONTROLD_API_TOKEN_READ is required");
  const baseUrl = (env.CONTROLD_API_BASE_URL?.trim() || "https://api.controld.com").replace(/\/+$/, "");
  const parsed = new URL(baseUrl); // throws on garbage
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("CONTROLD_API_BASE_URL must use https");
  }
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error("CONTROLD_API_BASE_URL must be a plain origin (optionally with a path prefix)");
  }
  return {
    readToken,
    writeToken: env.CONTROLD_API_TOKEN_WRITE?.trim() || undefined,
    baseUrl,
    orgId: env.CONTROLD_ORG_ID?.trim() || undefined,
  };
}
