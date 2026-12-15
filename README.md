# controld-mcp

An [MCP](https://modelcontextprotocol.io) server for the [Control D](https://controld.com) DNS API. It lets an MCP client (Claude Desktop, Claude Code, and others) read your Control D profiles, filters, services, custom rules and endpoints. If you give it a write token, it can also change rules, filters and services and pause profiles. Every change needs an explicit `confirm: true`.

> **Community project.** This is not made, endorsed or supported by Control D. "Control D" is their trademark. Use at your own risk.

## Tools

Read tools (always available, use the read token):

| Tool | API call |
|---|---|
| `whoami` | `GET /users` |
| `list_profiles` | `GET /profiles` |
| `get_profile` | profile entry from `GET /profiles` plus `GET /profiles/{id}/default` |
| `list_filters` | `GET /profiles/{id}/filters` and `/filters/external` |
| `list_profile_services` | `GET /profiles/{id}/services` |
| `list_service_categories` | `GET /services/categories` |
| `list_services_in_category` | `GET /services/categories/{category}` |
| `list_rules` | `GET /profiles/{id}/rules/{folder_id}` (0 = root) |
| `list_rule_folders` | `GET /profiles/{id}/groups` |
| `list_endpoints` | `GET /devices` |

Write tools (registered only when `CONTROLD_API_TOKEN_WRITE` is set):

| Tool | API call |
|---|---|
| `create_rules` | `POST /profiles/{id}/rules` |
| `modify_rules` | `PUT /profiles/{id}/rules` |
| `delete_rule` | `DELETE /profiles/{id}/rules/{hostname}` |
| `toggle_rule` | `PUT /profiles/{id}/rules` (keeps the rule's action and target) |
| `pause_profile` / `resume_profile` | `PUT /profiles/{id}` with `disable_ttl` |
| `set_filter` | `PUT /profiles/{id}/filters/filter/{filter}` |
| `set_service` | `PUT /profiles/{id}/services/{service}` |

Activity logs, analytics and statistics are left out on purpose because they hold browsing history.

## Install and run

Requires Node.js 22 or newer.

```sh
git clone https://github.com/ByAnz12/controld-mcp.git
cd controld-mcp
npm install
npm run build
CONTROLD_API_TOKEN_READ=<your-read-token> node dist/index.js
```

The server speaks MCP over stdio, so you normally let your MCP client start it.

### Environment variables

| Variable | Required | Meaning |
|---|---|---|
| `CONTROLD_API_TOKEN_READ` | yes | Read token. The server refuses to start without it. |
| `CONTROLD_API_TOKEN_WRITE` | no | Write token. Without it, no write tools are registered. |
| `CONTROLD_API_BASE_URL` | no | Defaults to `https://api.controld.com`. |
| `CONTROLD_ORG_ID` | no | Sent as `X-Force-Org-Id` to act inside a sub-organization. |

Create tokens in the API Tokens section of the Control D dashboard. Pick the **Read** type for the read token. Restricting each token to your own IPs is a good idea.

### MCP client config

```json
{
  "mcpServers": {
    "controld": {
      "command": "node",
      "args": ["/path/to/controld-mcp/dist/index.js"],
      "env": {
        "CONTROLD_API_TOKEN_READ": "<your-read-token>",
        "CONTROLD_API_TOKEN_WRITE": "<optional-write-token>"
      }
    }
  }
}
```

Leave out `CONTROLD_API_TOKEN_WRITE` for a read-only server.

## Security model

- **Two tokens.** GET requests use the read token. Changes use the write token. Without a write token the write tools are not registered, so the client never sees them.
- **Confirm gate.** Every write tool takes `confirm`. Unless it is exactly `true`, the tool returns a preview of the request it would send and changes nothing. With `confirm: true` it sends the request, reads the state back and reports whether it matches (`readback.matches`). Pause state is not exposed by the documented read endpoints, so pause and resume report `matches: null`.
- **No generic request tool.** There is no "call any path" or "fetch any URL" tool. Requests are limited to a fixed list of documented routes (`src/api.ts`). Path segments are validated and URL-encoded, so tool input cannot add a path, query or host.
- **Token stays home.** Tokens are only sent to the configured base URL. Redirects are refused. Tokens are stripped from every error message and never logged.
- **No disk writes.** API responses are not saved. stdout carries the MCP protocol only; diagnostics go to stderr.

The Control D API is unversioned and may change without notice. All API contract details live in `src/api.ts`.

## Development

```sh
npm run build   # tsc
npm test        # build, then node --test (fetch is mocked, no network)
```

## License

MIT. See [LICENSE](LICENSE).
