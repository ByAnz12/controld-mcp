import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/tools.js";
import { loadConfig } from "../dist/config.js";
import { buildPath, isAllowedRoute, ControlDClient } from "../dist/api.js";

const READ = "rd_PLACEHOLDER_read_token_0001";
const WRITE = "wr_PLACEHOLDER_write_token_0002";
const BASE = "https://api.example.test";
const PROFILE = "prof123";

/** Fake Control D API backed by in-memory state; records every call. */
function fakeApi() {
  const calls = [];
  const state = {
    rules: [{ PK: "existing.example", group: 0, order: 1, action: { do: 0, status: 1 } }],
    filters: [{ PK: "ads", status: 0 }],
    services: [],
  };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(status < 400 ? { success: true, body } : { success: false, error: { message: body } }), { status });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const form = init.body ? new URLSearchParams(init.body.toString()) : null;
    calls.push({ url: u.href, origin: u.origin, method, auth: init.headers?.Authorization, org: init.headers?.["X-Force-Org-Id"], form });
    const p = u.pathname;
    if (method === "GET") {
      if (p === "/users") return reply({ PK: "user_placeholder", status: 1 });
      if (p === "/profiles") return reply({ profiles: [{ PK: PROFILE, name: "Example" }] });
      if (p === `/profiles/${PROFILE}/default`) return reply({ default: { do: 1, status: 1 } });
      if (p === `/profiles/${PROFILE}/groups`) return reply({ groups: [] });
      if (p === `/profiles/${PROFILE}/rules/0`) return reply({ rules: state.rules });
      if (p === `/profiles/${PROFILE}/filters`) return reply({ filters: state.filters });
      if (p === `/profiles/${PROFILE}/filters/external`) return reply({ filters: [] });
      if (p === `/profiles/${PROFILE}/services`) return reply({ services: state.services });
      if (p === "/devices") return reply({ devices: [] });
      if (p === "/boom") return reply(`bad token ${READ}`, 401);
    }
    if (method === "POST" && p === `/profiles/${PROFILE}/rules`) {
      for (const h of form.getAll("hostnames[]"))
        state.rules.push({ PK: h, group: 0, action: { do: Number(form.get("do")), status: Number(form.get("status")), via: form.get("via") ?? undefined } });
      return reply({ rules: [] });
    }
    if (method === "PUT" && p === `/profiles/${PROFILE}/rules`) {
      for (const h of form.getAll("hostnames[]")) {
        const r = state.rules.find((x) => x.PK === h);
        r.action = { do: Number(form.get("do")), status: Number(form.get("status")) };
      }
      return reply({ rules: [] });
    }
    if (method === "DELETE" && p.startsWith(`/profiles/${PROFILE}/rules/`)) {
      const h = decodeURIComponent(p.split("/").pop());
      state.rules = state.rules.filter((x) => x.PK !== h);
      return reply({});
    }
    if (method === "PUT" && p === `/profiles/${PROFILE}/filters/filter/ads`) {
      state.filters[0].status = Number(form.get("status"));
      return reply({ filters: ["ads"] });
    }
    if (method === "PUT" && p === `/profiles/${PROFILE}`) return reply({ profiles: [] });
    return reply(`unexpected ${method} ${p}`, 404);
  };
  return { fetch, calls, state };
}

async function connect(env, api = fakeApi()) {
  const server = createServer(loadConfig(env), api.fetch);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, api };
}
const env = (write = true, extra = {}) => ({
  CONTROLD_API_TOKEN_READ: READ,
  ...(write ? { CONTROLD_API_TOKEN_WRITE: WRITE } : {}),
  CONTROLD_API_BASE_URL: BASE + "/",
  ...extra,
});
const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...r, text: r.content.map((c) => c.text).join("\n") };
};
const noTokens = (s) => {
  assert.ok(!s.includes(READ), "read token leaked");
  assert.ok(!s.includes(WRITE), "write token leaked");
};

const WRITE_TOOLS = ["create_rules", "modify_rules", "delete_rule", "toggle_rule", "pause_profile", "resume_profile", "set_filter", "set_service"];

test("config: read token required, base URL trailing slash stripped", () => {
  assert.throws(() => loadConfig({}), /CONTROLD_API_TOKEN_READ is required/);
  assert.equal(loadConfig({ CONTROLD_API_TOKEN_READ: "x" }).baseUrl, "https://api.controld.com");
  assert.equal(loadConfig(env()).baseUrl, BASE);
  assert.throws(() => loadConfig({ CONTROLD_API_TOKEN_READ: "x", CONTROLD_API_BASE_URL: "http://evil.example" }), /https/);
});

test("read-only mode: no write tools listed without the write token", async () => {
  const { client } = await connect(env(false));
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes("list_profiles"));
  for (const w of WRITE_TOOLS) assert.ok(!names.includes(w), `${w} should not be registered`);
  assert.ok(!names.some((n) => /request|fetch|http|raw/i.test(n)), "no generic request tool");
});

test("write mode lists write tools, each requiring confirm; still no generic request tool", async () => {
  const { client } = await connect(env(true));
  const tools = (await client.listTools()).tools;
  for (const w of WRITE_TOOLS) {
    const t = tools.find((x) => x.name === w);
    assert.ok(t, `${w} missing`);
    assert.ok(t.inputSchema.properties.confirm, `${w} lacks confirm`);
  }
  assert.ok(!tools.some((t) => /request|fetch|http|raw/i.test(t.name)));
});

test("token routing: reads use read token, writes use write token, only to base URL, org header sent", async () => {
  const { client, api } = await connect(env(true, { CONTROLD_ORG_ID: "org_placeholder" }));
  await call(client, "list_profiles");
  await call(client, "create_rules", { profile_id: PROFILE, hostnames: ["new.example"], action: "block", confirm: true });
  for (const c of api.calls) {
    assert.equal(c.origin, BASE);
    assert.equal(c.org, "org_placeholder");
    assert.equal(c.auth, `Bearer ${c.method === "GET" ? READ : WRITE}`);
  }
  assert.ok(api.calls.some((c) => c.method === "POST"));
});

test("confirm gate: mutations without confirm true send nothing but a preview", async () => {
  const { client, api } = await connect(env(true));
  const cases = [
    ["create_rules", { profile_id: PROFILE, hostnames: ["a.example"], action: "block" }],
    ["modify_rules", { profile_id: PROFILE, hostnames: ["existing.example"], action: "bypass", confirm: false }],
    ["delete_rule", { profile_id: PROFILE, hostname: "existing.example" }],
    ["toggle_rule", { profile_id: PROFILE, hostname: "existing.example", enabled: false }],
    ["pause_profile", { profile_id: PROFILE, minutes: 10 }],
    ["resume_profile", { profile_id: PROFILE }],
    ["set_filter", { profile_id: PROFILE, filter: "ads", enabled: true }],
    ["set_service", { profile_id: PROFILE, service: "svc", action: "block" }],
  ];
  for (const [name, args] of cases) {
    const r = await call(client, name, args);
    assert.ok(!r.isError, `${name}: ${r.text}`);
    const out = JSON.parse(r.text);
    assert.equal(out.preview, true, name);
    assert.equal(out.applied, false, name);
  }
  assert.deepEqual(api.calls.filter((c) => c.method !== "GET"), [], "no mutating request may be sent");
  assert.equal(api.state.rules.length, 1);
});

test("preview then confirm: create, toggle, delete apply and read back", async () => {
  const { client, api } = await connect(env(true));
  const args = { profile_id: PROFILE, hostnames: ["new.example"], action: "spoof", via: "192.0.2.1" };
  const preview = JSON.parse((await call(client, "create_rules", args)).text);
  assert.equal(preview.request.method, "POST");
  assert.deepEqual(preview.request.body["hostnames[]"], ["new.example"]);
  assert.equal(api.state.rules.length, 1);

  const done = JSON.parse((await call(client, "create_rules", { ...args, confirm: true })).text);
  assert.equal(done.applied, true);
  assert.equal(done.readback.matches, true);
  assert.equal(api.state.rules.length, 2);

  const toggled = JSON.parse((await call(client, "toggle_rule", { profile_id: PROFILE, hostname: "existing.example", enabled: false, confirm: true })).text);
  assert.equal(toggled.readback.matches, true);
  assert.equal(api.state.rules.find((r) => r.PK === "existing.example").action.status, 0);

  const deleted = JSON.parse((await call(client, "delete_rule", { profile_id: PROFILE, hostname: "new.example", confirm: true })).text);
  assert.equal(deleted.readback.matches, true);

  const filter = JSON.parse((await call(client, "set_filter", { profile_id: PROFILE, filter: "ads", enabled: true, confirm: true })).text);
  assert.equal(filter.readback.matches, true);

  const pause = JSON.parse((await call(client, "pause_profile", { profile_id: PROFILE, minutes: 5, confirm: true })).text);
  assert.equal(pause.applied, true);
  assert.equal(pause.readback.matches, null);
});

test("read-back mismatch is reported", async () => {
  const api = fakeApi();
  const orig = api.fetch;
  api.fetch = async (url, init = {}) => (init.method === "POST" ? new Response('{"success":true,"body":{}}') : orig(url, init));
  const { client } = await connect(env(true), api);
  const out = JSON.parse((await call(client, "create_rules", { profile_id: PROFILE, hostnames: ["ghost.example"], action: "block", confirm: true })).text);
  assert.equal(out.readback.matches, false);
});

test("path validation: only known routes, no URLs, no traversal", async () => {
  assert.ok(isAllowedRoute("GET", "/profiles"));
  assert.ok(isAllowedRoute("GET", "/profiles/abc/rules/0"));
  assert.ok(!isAllowedRoute("GET", "/profiles/abc/analytics"));
  assert.ok(!isAllowedRoute("GET", "/queries"));
  assert.ok(!isAllowedRoute("GET", "https://evil.example/profiles"));
  assert.ok(!isAllowedRoute("GET", "//evil.example/profiles"));
  assert.ok(!isAllowedRoute("GET", "/profiles?x=1"));
  assert.ok(!isAllowedRoute("DELETE", "/profiles/abc"));
  assert.ok(!isAllowedRoute("POST", "/profiles/abc/filters/filter/ads"));
  assert.throws(() => buildPath("/profiles/{}", "../users"));
  assert.throws(() => buildPath("/profiles/{}", "a/b"));
  assert.throws(() => buildPath("/profiles/{}", "https://evil.example"));
  assert.throws(() => buildPath("/profiles/{}", ".."));
  assert.equal(buildPath("/profiles/{}/rules/{}", "abc", "*.example.com"), "/profiles/abc/rules/*.example.com");

  const api = fakeApi();
  const client = new ControlDClient(loadConfig(env()), api.fetch);
  await assert.rejects(client.get("https://evil.example/users"), /not allowed/);
  await assert.rejects(client.get("/profiles/x/analytics"), /not allowed/);
  assert.equal(api.calls.length, 0);

  // tool inputs that try to escape the path are rejected before any request
  const { client: mcp, api: api2 } = await connect(env(true));
  const r = await call(mcp, "list_rules", { profile_id: "../../users" });
  assert.equal(r.isError, true);
  const r2 = await call(mcp, "delete_rule", { profile_id: PROFILE, hostname: "https://evil.example/x", confirm: true });
  assert.equal(r2.isError, true);
  assert.equal(api2.calls.length, 0);
});

test("no token in error or output text", async () => {
  const api = fakeApi();
  const client = new ControlDClient(loadConfig(env()), async () => {
    throw new Error(`connect failed with ${READ} and ${WRITE}`);
  });
  await assert.rejects(client.get("/users"), (e) => (noTokens(e.message), true));

  // API error body echoing the token
  const echo = async () => new Response(JSON.stringify({ success: false, error: { message: `invalid ${READ}` } }), { status: 401 });
  const { client: mcp } = await connect(env(true), { ...api, fetch: echo });
  for (const [name, args] of [["whoami", {}], ["list_profiles", {}], ["create_rules", { profile_id: PROFILE, hostnames: ["x.example"], action: "block", confirm: true }]]) {
    const r = await call(mcp, name, args);
    assert.equal(r.isError, true);
    assert.match(r.text, /redacted/);
    noTokens(r.text);
  }

  // successful outputs never include tokens either
  const { client: ok } = await connect(env(true));
  for (const name of ["whoami", "list_profiles", "list_endpoints"]) noTokens((await call(ok, name)).text);
  noTokens((await call(ok, "create_rules", { profile_id: PROFILE, hostnames: ["y.example"], action: "block" })).text);
});
