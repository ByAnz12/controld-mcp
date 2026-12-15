import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ControlDClient, buildPath, type Body, type Method } from "./api.js";
import type { Config } from "./config.js";

const ACTIONS = { block: 0, bypass: 1, spoof: 2, redirect: 3 } as const;
type ActionName = keyof typeof ACTIONS;
const actionName = (n: number) => (Object.keys(ACTIONS) as ActionName[]).find((k) => ACTIONS[k] === n) ?? n;

const profileId = z.string().min(1).max(64).describe("Profile primary key (PK) from list_profiles");
const hostname = z.string().min(1).max(253).describe("Hostname, e.g. example.com or *.example.com");
const action = z.enum(["block", "bypass", "spoof", "redirect"]);
const via = z.string().max(253).optional().describe("Spoof target (IPv4 or hostname) or redirect location identifier");
const confirm = z
  .boolean()
  .optional()
  .describe("Must be true to apply. Without it the tool only returns a preview and changes nothing.");

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });

interface Rule {
  PK: string;
  group: number;
  action: { do: number; via?: string; via_v6?: string; status: number };
}

export function createServer(config: Config, fetchImpl: typeof fetch = globalThis.fetch): McpServer {
  const api = new ControlDClient(config, fetchImpl);
  const server = new McpServer({ name: "controld-mcp", version: "0.1.0" });

  // Every handler runs through here so no error text can carry a token.
  const safe =
    <A>(fn: (args: A) => Promise<Result>) =>
    async (args: A): Promise<Result> => {
      try {
        return await fn(args);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text", text: api.redact(msg) }], isError: true };
      }
    };

  const read = (name: string, description: string, shape: z.ZodRawShape, fn: (a: any) => Promise<unknown>) =>
    server.registerTool(
      name,
      { description, inputSchema: shape, annotations: { readOnlyHint: true, openWorldHint: true } },
      safe(async (a: any) => ok(await fn(a))) as any,
    );

  read("whoami", "Account info for the read token (GET /users). Use to check the connection.", {}, () => api.get("/users"));
  read("list_profiles", "List all profiles (policies) on the account.", {}, () => api.get("/profiles"));
  read("get_profile", "One profile from the profile list plus its Default Rule.", { profile_id: profileId }, async ({ profile_id }) => {
    const { profiles } = await api.get("/profiles");
    const profile = (profiles ?? []).find((p: any) => p.PK === profile_id);
    if (!profile) throw new Error(`Profile not found: ${profile_id}`);
    const { default: defaultRule } = await api.get(buildPath("/profiles/{}/default", profile_id));
    return { ...profile, default_rule: defaultRule };
  });
  read("list_filters", "Native and third-party filters on a profile, with their on/off state.", { profile_id: profileId }, async ({ profile_id }) => ({
    native: (await api.get(buildPath("/profiles/{}/filters", profile_id))).filters,
    external: (await api.get(buildPath("/profiles/{}/filters/external", profile_id))).filters,
  }));
  read("list_profile_services", "Services that have a rule on this profile.", { profile_id: profileId }, ({ profile_id }) =>
    api.get(buildPath("/profiles/{}/services", profile_id)),
  );
  read("list_service_categories", "Service catalog categories.", {}, () => api.get("/services/categories"));
  read(
    "list_services_in_category",
    "All services in a catalog category (use the category PK from list_service_categories).",
    { category: z.string().min(1).max(64) },
    ({ category }) => api.get(buildPath("/services/categories/{}", category)),
  );
  read(
    "list_rules",
    "Custom rules in one folder of a profile. folder_id 0 (default) is the root folder.",
    { profile_id: profileId, folder_id: z.number().int().min(0).default(0) },
    ({ profile_id, folder_id }) => api.get(buildPath("/profiles/{}/rules/{}", profile_id, folder_id)),
  );
  read("list_rule_folders", "Custom rule folders (groups) in a profile.", { profile_id: profileId }, ({ profile_id }) =>
    api.get(buildPath("/profiles/{}/groups", profile_id)),
  );
  read("list_endpoints", "All Endpoints (devices / resolvers) on the account.", {}, () => api.get("/devices"));

  if (!api.canWrite) return server;

  // ---- write tools: registered only when CONTROLD_API_TOKEN_WRITE is set ----

  async function allRules(pid: string): Promise<Rule[]> {
    const { groups = [] } = await api.get(buildPath("/profiles/{}/groups", pid));
    const folders = [0, ...groups.map((g: any) => g.PK)];
    const lists = await Promise.all(folders.map((f) => api.get(buildPath("/profiles/{}/rules/{}", pid, f))));
    return lists.flatMap((l: any) => l.rules ?? []);
  }
  const findRule = (rules: Rule[], host: string) => rules.find((r) => r.PK.toLowerCase() === host.toLowerCase());

  interface Plan {
    method: Exclude<Method, "GET">;
    path: string;
    body?: Body;
    summary: string;
  }
  type Verify = () => Promise<{ matches: boolean | null; observed: unknown; note?: string }>;

  /** Preview unless confirm === true; otherwise apply, then read back and compare. */
  async function gated(confirmed: boolean | undefined, plan: Plan, verify: Verify): Promise<Result> {
    const request = { method: plan.method, path: plan.path, body: plan.body };
    if (confirmed !== true) {
      return ok({ preview: true, applied: false, summary: plan.summary, request, next: "Call again with confirm: true to apply." });
    }
    const response = await api.mutate(plan.method, plan.path, plan.body);
    let readback;
    try {
      readback = await verify();
    } catch (err) {
      readback = { matches: null, observed: null, note: `Read-back failed: ${(err as Error).message}` };
    }
    return ok({ applied: true, summary: plan.summary, request, response, readback });
  }

  const write = (name: string, description: string, shape: z.ZodRawShape, fn: (a: any) => Promise<Result>) =>
    server.registerTool(
      name,
      { description: `${description} Requires confirm: true; otherwise returns a preview only.`, inputSchema: { ...shape, confirm }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } },
      safe(fn) as any,
    );

  const ruleShape = {
    profile_id: profileId,
    hostnames: z.array(hostname).min(1).max(100),
    action,
    enabled: z.boolean().default(true),
    via,
    via_v6: z.string().max(64).optional().describe("Spoof IPv6 target (AAAA)"),
    folder_id: z.number().int().min(0).optional().describe("Folder ID; root if omitted"),
    comment: z.string().max(64).optional(),
  };
  const ruleBody = (a: any): Body => ({
    do: ACTIONS[a.action as ActionName],
    status: a.enabled ? 1 : 0,
    via: a.via,
    via_v6: a.via_v6,
    group: a.folder_id,
    comment: a.comment,
    "hostnames[]": a.hostnames,
  });
  const verifyRules = (a: any): Verify => async () => {
    const rules = await allRules(a.profile_id);
    const observed = a.hostnames.map((h: string) => ({ hostname: h, rule: findRule(rules, h) ?? null }));
    const matches = observed.every(
      ({ rule }: { rule: Rule | null }) =>
        rule &&
        rule.action.do === ACTIONS[a.action as ActionName] &&
        rule.action.status === (a.enabled ? 1 : 0) &&
        (a.via === undefined || rule.action.via === a.via) &&
        (a.folder_id === undefined || rule.group === a.folder_id),
    );
    return { matches, observed };
  };

  for (const [name, method, verb] of [
    ["create_rules", "POST", "Create"],
    ["modify_rules", "PUT", "Modify"],
  ] as const) {
    write(name, `${verb} custom rules for one or more hostnames on a profile.`, ruleShape, (a) =>
      gated(
        a.confirm,
        {
          method,
          path: buildPath("/profiles/{}/rules", a.profile_id),
          body: ruleBody(a),
          summary: `${verb} ${a.action}${a.enabled ? "" : " (disabled)"} rule for ${a.hostnames.join(", ")} on profile ${a.profile_id}`,
        },
        verifyRules(a),
      ),
    );
  }

  write("delete_rule", "Delete one custom rule by hostname.", { profile_id: profileId, hostname }, (a) =>
    gated(
      a.confirm,
      { method: "DELETE", path: buildPath("/profiles/{}/rules/{}", a.profile_id, a.hostname), summary: `Delete rule ${a.hostname} on profile ${a.profile_id}` },
      async () => {
        const rule = findRule(await allRules(a.profile_id), a.hostname);
        return { matches: !rule, observed: rule ?? "rule no longer present" };
      },
    ),
  );

  write("toggle_rule", "Turn an existing custom rule on or off, keeping its action and target.", { profile_id: profileId, hostname, enabled: z.boolean() }, async (a) => {
    const current = findRule(await allRules(a.profile_id), a.hostname);
    if (!current) throw new Error(`Rule not found: ${a.hostname}`);
    const args = {
      profile_id: a.profile_id,
      hostnames: [current.PK],
      action: actionName(current.action.do),
      enabled: a.enabled,
      via: current.action.via || undefined,
      via_v6: current.action.via_v6 || undefined,
      folder_id: current.group,
    };
    return gated(
      a.confirm,
      { method: "PUT", path: buildPath("/profiles/{}/rules", a.profile_id), body: ruleBody(args), summary: `Turn ${a.enabled ? "on" : "off"} rule ${current.PK} (currently ${current.action.status ? "on" : "off"})` },
      verifyRules(args),
    );
  });

  const pauseNote = "Pause state is not exposed by the documented read endpoints, so it cannot be verified.";
  const profileExists: Verify = async () => ({ matches: null, observed: null, note: pauseNote });

  write("pause_profile", "Pause (disable) a profile for a number of minutes.", { profile_id: profileId, minutes: z.number().int().min(1).max(60 * 24 * 30) }, (a) =>
    gated(
      a.confirm,
      { method: "PUT", path: buildPath("/profiles/{}", a.profile_id), body: { disable_ttl: Math.floor(Date.now() / 1000) + a.minutes * 60 }, summary: `Pause profile ${a.profile_id} for ${a.minutes} minutes` },
      profileExists,
    ),
  );
  write("resume_profile", "Resume a paused profile now.", { profile_id: profileId }, (a) =>
    gated(a.confirm, { method: "PUT", path: buildPath("/profiles/{}", a.profile_id), body: { disable_ttl: 0 }, summary: `Resume profile ${a.profile_id}` }, profileExists),
  );

  write("set_filter", "Enable or disable a filter (native or third-party) on a profile. Use the filter PK from list_filters.", { profile_id: profileId, filter: z.string().min(1).max(64), enabled: z.boolean() }, (a) =>
    gated(
      a.confirm,
      { method: "PUT", path: buildPath("/profiles/{}/filters/filter/{}", a.profile_id, a.filter), body: { status: a.enabled ? 1 : 0 }, summary: `${a.enabled ? "Enable" : "Disable"} filter ${a.filter} on profile ${a.profile_id}` },
      async () => {
        const native = (await api.get(buildPath("/profiles/{}/filters", a.profile_id))).filters ?? [];
        const external = (await api.get(buildPath("/profiles/{}/filters/external", a.profile_id))).filters ?? [];
        const f = [...native, ...external].find((x: any) => x.PK === a.filter);
        return { matches: f ? f.status === (a.enabled ? 1 : 0) : false, observed: f ? { PK: f.PK, status: f.status } : "filter not found" };
      },
    ),
  );

  write(
    "set_service",
    "Create or change the rule for a service on a profile (service PK from list_services_in_category).",
    { profile_id: profileId, service: z.string().min(1).max(64), action, enabled: z.boolean().default(true), via },
    (a) =>
      gated(
        a.confirm,
        {
          method: "PUT",
          path: buildPath("/profiles/{}/services/{}", a.profile_id, a.service),
          body: { do: ACTIONS[a.action as ActionName], status: a.enabled ? 1 : 0, via: a.via },
          summary: `Set service ${a.service} to ${a.action}${a.enabled ? "" : " (disabled)"} on profile ${a.profile_id}`,
        },
        async () => {
          const { services = [] } = await api.get(buildPath("/profiles/{}/services", a.profile_id));
          const s = services.find((x: any) => x.PK === a.service);
          const matches = Boolean(s && s.action?.do === ACTIONS[a.action as ActionName] && s.action?.status === (a.enabled ? 1 : 0));
          return { matches, observed: s ? { PK: s.PK, action: s.action } : "service rule not found" };
        },
      ),
  );

  return server;
}
