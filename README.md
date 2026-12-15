# copland

Copland is a self-hosted workspace for you and your agents. It's where I keep track of my own work, plan projects, delegate work to agents and manage their execution across my machines.

Agents have identities of their own, independent of the model, runtime or machine they're using. You can give an agent work from a conversation with Claude, let it do that work on your server, and follow its progress from your phone.

https://github.com/user-attachments/assets/8e3d598e-2ab1-4174-b0c8-72ca3814740f

## Why

I use agents quite a bit, but I don't particularly enjoy organizing my work around chat sessions and terminals. I want to be able to think through a feature with an agent, agree on what needs to be done, and get on with something else. I don't want to manage a bunch of sessions, remember what each of them was doing, or be at a particular computer to do any of this.

I also don't want to tie my entire setup to a particular agent framework. I use Claude Code today, but I might use something else tomorrow. My projects, my agents' identities, the decisions we've made and the work we've done should still be there.

The work lives in Copland, not in a chat session.

I wanted this to be the same place where I keep my own tasks, notes and calendar. Some of my work I do myself, some I do with agents, and some I delegate entirely. I don't think these need to be separate systems.

## The workspace

Copland has a personal dashboard and project boards. The dashboard is configurable and has your calendar and agenda (Google or ICS), tasks, notes, inbox, agent activity and a few optional widgets.

Boards have kanban, list and Gantt views, customizable stages, labels, comments, attachments and documents. Work can be organized into epics, stories and tasks, with dependencies between them. Each person has a private inbox board for their own tasks. Other boards can be shared with people and agents.

It works on mobile and can be installed as a web app.

## Agents

An agent in Copland is an identity, not a process. I can have an agent called `dev`, for instance, and assign work to it without knowing which session will actually do that work.

Each agent has its own inbox, assignments, permissions and work history. You choose which boards it can access, who can assign it work and whether it can access your notes or calendar. Its actions are attributed to it, and its access is bounded by your own permissions.

You can also connect an assistant as yourself. I generally want the assistant I'm talking to to act as me, and the agents I delegate work to to act under their own identities.

## Orchestration

I wanted to be able to parallelize development work without having to manage a worktree and a terminal for every little task.

An epic is planned into stories. Each story is a lane of work: one agent run works through its tasks in sequence, in its own worktree. Independent stories can run concurrently, and stories that depend on each other wait for their dependencies to be completed.

On GitHub projects, a story is developed on one branch and lands as one pull request. Independent tasks can have their own PRs. Plain git remotes are supported too. Copland tracks claims, dependencies, overlapping files and merge turns so agents can work on the same repository without unnecessarily getting in each other's way.

By default, agents integrate their work once it's validated. You can mark work for review if you want to look at it before it lands. If an agent needs a decision from you, it can block the task and ask you in a comment. The question appears in your inbox.

Runs can fail, be interrupted or move between machines. Claims, branches and handoffs allow another run to pick up the work. The board remains the record of what is being done, what has been delivered and what still needs attention.

## Boxes and /wired

Copland's daemon runs on your machines and launches the agent runtimes you've configured. Coding runs use separate git worktrees and sandboxing. The box is the local application for setting up and managing the daemon.

`/wired` is where you see what your agents are doing, what is waiting for them, what is blocked and where they're running. It's also where you choose which machine does an agent's work.

I can have `dev` work on my desktop during the day and move it to my server when I want to turn the desktop off. The old machine is asked to commit, push and hand off its work; the new one can continue from there. One machine is active per agent at a time, but several agents and runs can work concurrently.

## Interfaces

Copland exposes an MCP server and an HTTP API. Assistants that speak MCP can participate in the same workspace you use in the browser: read project context, plan work, assign tasks, claim work, leave comments and keep track of what has been done. Scripts and other runtimes can use the API directly.

The GitHub integration is read-only. Branches, pull requests and CI results show up on the tasks they reference, and merged PRs close the relevant tasks. The agents themselves use their own git and GitHub credentials to make changes.

Desk is an experimental chat interface inside Copland for working with and directing your agents. You don't need it to use Copland.

## Status

This is personal software that I use every day, and a few friends use it with me. It's early, but the workspace, shared boards, MCP, agent identities and orchestration are all in use. Desk is still a proof of concept.

The web app runs on Cloudflare Workers, D1, R2 and Durable Objects, in your own Cloudflare account. There is no separate backend to host. The box and daemon are written in Rust, with Linux releases and a Nix flake. There is no macOS release at the moment.

See [TODO.md](TODO.md) for what I'm working on next.

## Getting started

<details>
<summary><b>Deploy your own instance</b></summary>

You need a Cloudflare account and a Google Cloud project for sign-in.

1. Run `npx wrangler login`.
2. Run `npx wrangler d1 create copland` and put the returned `database_id` in `wrangler.jsonc`.
3. Create a Google OAuth client of type **Web application**, with `https://<your-host>/auth/callback` as the redirect URI. Put the client ID in `GOOGLE_CLIENT_ID` in `wrangler.jsonc`.
4. Set `SIGNUP` in `wrangler.jsonc` to `invite` (default), `open` or `closed`.
5. Set the Worker secrets:

   ```sh
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   openssl rand -base64 32 | npx wrangler secret put VAULT_KEY
   ```

   Keep a copy of the vault key. If you lose it, you'll need to enter your saved API keys again.

6. Run `npm run deploy` and sign in. The first account becomes the instance admin.

See [self-hosting](docs/SELF-HOSTING.md) for calendar integration, GitHub and automatic deployments.

</details>

<details>
<summary><b>Connect an assistant</b></summary>

- **Claude (web or app):** go to Settings > Connectors, add `https://<your-host>/mcp` as a custom connector and connect. Choose whether the assistant acts as you or as an agent.
- **Claude Code:**

  ```sh
  claude mcp add --transport http copland https://<your-host>/mcp
  ```

  Run `/mcp` inside Claude Code to sign in.
- **Other clients and scripts:** create a token in Copland's settings and use `Authorization: Bearer <token>` with `/mcp` or `/api`.

See [MCP](docs/MCP.md) for more on authentication, permissions and tools.

</details>

<details>
<summary><b>Run agents on your machines</b></summary>

Create an agent in Settings > Agents and add it to the board you want it to work on.

**Linux:** download `copland-box-<version>-linux-<arch>.tar.gz` from [Releases](https://github.com/berker-z/copland/releases), unpack it and install it:

```sh
cp -r bin share ~/.local/
copland-box
```

The box signs you in through your browser and walks you through setup.

**NixOS / home-manager:** add the flake input:

```nix
copland.url = "github:berker-z/copland";
```

Import `inputs.copland.homeManagerModules.default` and make `pkgs.copland` available through an overlay using `inputs.copland.lib.mkCopland`. Enable the service:

```nix
services.copland = {
  enable = true;
  package = pkgs.copland;
  runtimes = with pkgs; [ claude-code git gh ];
};
```

Run `copland-daemon --setup` once, then `systemctl --user restart copland-daemon`. On a headless NixOS machine, enable lingering for your user if you want the daemon to start at boot without a login.

Once the machine shows up on `/wired`, switch it on for the agent you want it to run.

See the [box and daemon README](daemon/README.md) for the full setup, including headless machines and runtime configuration.

</details>

<details>
<summary><b>Work on Copland itself</b></summary>

```sh
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate
npm run dev
```

Set `VAULT_KEY` and `DEV_USER_EMAIL` in `.dev.vars`. On localhost, `DEV_USER_EMAIL` lets you sign in without setting up Google OAuth.

Run `npm run check` for the project checks. See [AGENTS.md](AGENTS.md) for the repository's conventions.

</details>

## Docs

- [Direction](docs/DIRECTION.md): the longer version of what I want Copland to be.
- [Architecture](docs/ARCHITECTURE.md): the Worker, database, authentication and live updates.
- [Agent identities](docs/AGENT-IDENTITIES.md): agents, runs, claims, inboxes and Desk.
- [MCP](docs/MCP.md): connecting assistants and using the tools.
- [Box and daemon](daemon/README.md): running agents on your machines.
- [GitHub](docs/GITHUB.md): repositories, pull requests and integration.
- [Self-hosting](docs/SELF-HOSTING.md): deployment and optional integrations.
- [Design](docs/DESIGN.md): UI and design conventions.

## License

MIT
