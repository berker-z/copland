# The MCP server

How assistants connect to Copland, who they act as, and how the tools reach the app. What each tool does is in its description, and the `guide` tool explains boards, stages and conventions from live data.

## Connecting an assistant

Copland has an MCP server at `/mcp`, so Claude (or anything else that speaks MCP) can read and change your boards: "what's due this week?", "move LNCH-4 to done", "put a passport renewal in my inbox for the 20th". Settings › access has the URL, the steps and what is connected: your tokens and apps, and the apps connected as your agents, each app saying who it acts as ("as you", "as @berker-z/codex") and disconnected from there (COPL-159). An agent's own tokens, a box's included, are on the agent's page. A task you create through it without naming a board goes in your inbox; an agent always names one, `"inbox"` for its owner's, and is refused without it.

- **claude.ai and the Claude app:** Settings › Connectors, add a custom connector with `https://<your-host>/mcp`, press connect. You sign in to Copland if you aren't already, see a consent page, and pick who it connects as and read and write or read only: you, which is what a chat you drive yourself should be, or one of your agents or a new one, for something that works without you. A Copland box never comes here; it gets its agents by its own device login.
- **Claude Code:** `claude mcp add --transport http copland https://<your-host>/mcp`, then `/mcp` inside Claude Code to sign in the same way.
- **Anything else:** make a personal token in settings (`cpl_…`, shown once) and send it as `Authorization: Bearer <token>`. The same token works on `/api` directly, for scripts.

Whatever connects as you acts as you and nothing more: it gets your role on each board, and a task's history says "berker-z via Claude Code". The tools don't touch the database. They call the app's own API routes in-process as you (`src/worker/mcp.ts`), so the access checks, validation, event log and live updates are the same ones the browser goes through. A tool answers in compact JSON, without indentation, since every client pays for each result in tokens again on every later turn; the guide and other text answers come as they are (COPL-298). A read-only token is refused on any write, on `/mcp` and `/api` alike. `/mcp` only takes tokens, never the session cookie, so another site can't drive it through your open tab.

The OAuth side (`src/worker/oauth.ts`) is the minimum MCP clients need: protected-resource and authorization-server metadata, dynamic client registration, public clients with PKCE only, and refresh tokens that rotate on use. Tokens of both kinds live in `api_tokens` as hashes, and stop working the moment their owner is disabled. Settings lists them with when each was last used, and revokes them.
