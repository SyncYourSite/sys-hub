<p align="center">
  <img src="docs/banner.svg" alt="SyS Hub: orchestrate Claude Code agents across your machines" width="100%">
</p>

<p align="center">
  <a href="https://github.com/SyncYourSite/sys-hub/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/SyncYourSite/sys-hub/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Status: work in progress" src="https://img.shields.io/badge/status-work%20in%20progress-e5a23c">
  <img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-4cc9f0">
  <img alt="Node.js 22.18 or later" src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-6dbb86">
  <img alt="TypeScript, no build step" src="https://img.shields.io/badge/TypeScript-no%20build%20step-3178c6">
  <img alt="Runtime dependencies: 1" src="https://img.shields.io/badge/runtime%20deps-1-8e9096">
</p>

<p align="center">
  <b>English</b> · <a href="README.fr.md">Français</a>
</p>

**SyS Hub** is a self-hosted control room for [Claude Code](https://docs.anthropic.com/en/docs/claude-code) agents.
You describe a task once. The hub sends it through a **workflow** you designed (build → test → security scan → your
review → ship), across **your own machines**, over SSH. You watch every agent work live, answer their questions,
approve or refuse what they ask to do, and review the result before anything ships.

The hub itself never holds a Claude account, a GitHub token or your admin SSH key.

> [!WARNING]
> **This project is under active development and is not finished.** It works end to end in a local lab, but it is
> not production-ready. The YAML formats, the API and the UI can still change without notice. The interface is
> currently in **French only**. Feedback and issues are welcome; please don't rely on it for critical work yet.

<p align="center">
  <img src="docs/screenshots/workflow-question.png" alt="A workflow running: the build agent asks a question and waits for your answer" width="100%">
  <br><sub>A workflow running. The <code>build</code> agent needs a decision, so it asks and waits. The live activity feed is on the right.</sub>
</p>

---

## Why

Running one Claude Code session in a terminal is easy. Running **several agents with different roles on several
machines**, and keeping a human in control, is not:

- Who works on what, on which machine, in which copy of the code?
- How does the tester get the builder's code, and how does a failure go back to the builder?
- Where do you answer an agent's question, or approve a command it isn't allowed to run?
- How do you stop a central server from becoming a single place that holds every credential?

SyS Hub answers these questions with **plain, auditable building blocks**: Git branches carry the code, SSH with a
forced command carries the orders, and a single journal records everything.

## Features

### Workflows you can read

- A workflow is a small YAML file: **steps** (`input`, `agent`, `script`, `gate`, `command`) linked by **arrows**
  that carry the mission given to the next agent (`{{task}}`, `{{from.build.summary}}`, `{{human.comment}}`…).
- Arrows can branch on the result (`pass`, `fail`, `ok`, `fix`). Loops must declare a `max`: an agent can't loop forever.
- A visual editor (form, YAML or graph). A Claude session can also **propose** a workflow from a goal you describe.
  You review it, and nothing is written until you approve.
- The test verdict comes from a file the agent writes (`.hub/verdict.json`), not from guessing its prose.

<p align="center"><img src="docs/screenshots/workflow-editor.png" alt="The workflow editor" width="100%"></p>

### Humans stay in the loop

- **Questions**: when an agent needs a decision, it asks you (`.hub/question.json`) and pauses. You answer from the UI, and its session resumes.
- **Permissions**: a refused command becomes an approval request. *Allow and resume* adds the rule and continues the session.
- **Review gates**: the hub starts the branch's app for you, with a checklist written by the agent. Then you approve or ask for changes.
- **Inbox and alerts**: one place lists everything that is waiting for you.

<p align="center"><img src="docs/screenshots/workflow-review.png" alt="The human review gate at the end of a workflow" width="100%"></p>

### Live, everywhere

- **Activity**: one journal, streamed live (SSE). It records every command sent to a machine, every agent line, every question and every refusal.
- **Workspaces**: each run gets its own Git worktree. Small robot avatars show who is working, who is waiting and who failed. Each one shows its last action, in plain words.
- **Crash recovery**: if the hub restarts, it picks runs and workflows up where they were.

<p align="center"><img src="docs/screenshots/workspaces.png" alt="Workspaces: one card per agent copy of the code" width="100%"></p>

### Your machines, set up for you

- A **setup wizard** prepares each machine over SSH: a dedicated `agent` user, a restricted key, the node scripts, the tools, the repos, MCP and a health check.
- It **stops on what must stay human**: confirming the SSH fingerprint, adding the deploy key, and `claude login` on the machine.
  Run it again and it resumes where it stopped.
- **MCP configured once, applied everywhere**: you set your MCP servers on the hub. Each machine receives them, keeps the final say (`mcp.allow`), and is flagged if it drifts.
- **GitHub per machine**: connect a GitHub account on a machine with the device-code flow from the UI. The token stays on that machine.

### Tools around the agents

- **VS Code in the browser** (openvscode-server, relayed by the hub): open any agent's copy of the code. The Claude chat in VS Code can launch the selected workflow, or talk directly to one agent.
- **Brains**: a Git repository of shared context, holding agent roles, workflows, infrastructure and project notes. Only the hub writes to it, after your review. You can browse and edit it in **Obsidian**, which runs in its own container. Changes appear as a diff to publish or discard.

<p align="center"><img src="docs/screenshots/activity.png" alt="The live activity feed" width="49%"> <img src="docs/screenshots/light-theme.png" alt="Light theme" width="49%"></p>

### Teams of agents

- A `team` step: a **manager** agent splits the request into tasks (`.hub/tasks.json`), and up to N **dev** agents work on them at the same time, each on its own branch.
  When every task is done, the hub merges the branches into the workflow's branch. On a conflict, the workflow follows its `fail` arrow (for example back to the manager).
- One card per task, with a robot per dev: who works on what, who waits for a free machine, who asks you a question.
- **Plane** (optional): connect a [Plane](https://plane.so/open-source) project in *Connections*. When you launch a workflow, pick open work items: the manager receives them, the task cards link to them, and the hub moves them to *In progress* and *Done* and comments as the work advances.

<p align="center"><img src="docs/screenshots/team.png" alt="A team: the manager's tasks, one dev per task" width="100%"></p>

### A shared Docker VM, cleaned up for you

- Add a machine with the single capability `docker`. The wizard installs Docker, compose and a cleanup timer.
  Agents on the dev machines run `docker compose` there (`DOCKER_HOST=ssh://…`), each machine with its own key, limited to `docker system dial-stdio`.
- Every container belongs to its workflow (`COMPOSE_PROJECT_NAME=hub-<workflow>`, or a `syshub.owner` label). Every minute the hub sends the list of workflows still running.
  A container that no agent uses anymore is stopped and removed after a grace period, with its networks and volumes. If the hub goes silent, only very old containers are removed.
- *Infrastructure* shows the containers per workflow and the cleanup log, and lets you give or remove each machine's access.

### A test browser you can watch live

- An agent step with `browser: true` gets its own Chromium, in a container on the Docker VM, driven through Playwright MCP.
- You watch the same browser live in the hub. Click *Take control* to click and type in it yourself.
- The browser belongs to the workflow, so the same cleanup removes it.

<p align="center"><img src="docs/screenshots/test-browser.png" alt="The agent's test browser, live in the hub" width="100%"></p>

## How it works

```mermaid
flowchart TB
  UI["Web UI · 127.0.0.1"] <--> HUB
  subgraph HUB["SyS Hub · on your Mac"]
    direction LR
    API["JSON API + SSE"] --> ENG["Workflow engine"]
    ENG --> DB[("SQLite<br/>runs · journal")]
    ENG --> BR["Brains<br/>(Git repo)"]
  end
  HUB -- "SSH · restricted key · fixed commands only" --> DEV & QA
  subgraph DEV["Machine · dev"]
    direction TB
    E1["entry.sh<br/>whitelist"] --> C1["claude -p<br/>in a Git worktree"]
  end
  subgraph QA["Machine · qa"]
    direction TB
    E2["entry.sh<br/>whitelist"] --> C2["claude -p<br/>in a Git worktree"]
  end
  C1 -- "pushes branch hub/…" --> GIT[("Git remote")]
  C2 -- "fetches the same branch" --> GIT
```

1. You launch a workflow with a task. The engine picks a machine for each step from its declared capabilities (`build`, `qa`…).
2. The hub sends a **fixed command** (`start <id>`, `status`, `cancel`, `push`…) over SSH. On the machine, `entry.sh` checks it against a whitelist. The prompt goes through stdin, never through the command line.
3. Claude Code runs headless (`claude -p --output-format stream-json`) in a dedicated worktree, under the role written in the Brains.
4. **Code only travels through Git branches** (`hub/<id>`): the tester checks out exactly what the builder committed.
5. The engine follows the arrows according to the verdicts, and stops at gates and questions until you act.

## Security model

| Principle | How |
|---|---|
| No central credentials | The hub stores no Claude account, no GitHub token and no admin key. Each machine keeps its own `claude` login, done by you. |
| One restricted key per machine | `restrict,command="~/hub/bin/entry.sh"`: no shell, no port forwarding, only whitelisted commands, checked twice (hub, then machine). |
| Code goes through Git | Agents work in worktrees and commit. The hub pushes `hub/*` branches, and nothing is copied around by hand. |
| Agents never write the Brains | Shared context changes only through the hub, after a human review. Skills found on the internet stay in quarantine. |
| Hardened local API | JSON only, Origin check, optional token compared in constant time, 1 MB body limit, strict CSP (`default-src 'self'`, no inline script or style). Agent output is always rendered as text. |
| Secrets are masked | Detected secrets (API keys, tokens, private keys) are masked before anything is stored or displayed. |
| Local by default | The hub refuses to listen outside `127.0.0.1` without `HUB_TOKEN`. VS Code and Obsidian are relayed with a per-session token. |
| Narrow Docker access | A dev machine's key on the Docker VM can only run `docker system dial-stdio`, and the machine checks the VM fingerprint confirmed in the hub. The hub's key there only runs the whitelisted cleanup and browser commands. |
| The live browser stays local | Its viewer listens only inside its container. The hub relays it to `127.0.0.1`, and each request carries a per-browser token. |
| The Plane key stays on the hub | Stored with mode 600, never logged and never sent to the UI. Text coming from Plane is given to agents as quoted data, not as instructions. |

## Quick start (demo, no account needed)

Requirements: **Node.js ≥ 22.18** (TypeScript runs as is, with no build step), **Git** and **jq**.

```bash
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
npm install        # yaml, typescript, playwright-core (no browser download)
npm run demo       # simulated agents, real Git repos, live UI
```

Open the printed address, go to **Projets → demo → demo-live** and launch it. The `build` agent asks you a question
(« Quelle couleur pour le bouton d'envoi ? »). Answer it, and the work flows to `test` and `scan`, then stops at your review.
The demo uses a stub instead of Claude: it calls no API and costs nothing.

## Using it for real

1. Create a **Brains** folder (see [`examples/brains/`](examples/brains)):
   `global/claude/roles/*.md` (agent roles), `projects/<project>/pipelines/*.yml` (workflows),
   `infra/nodes.yml` (machines), `infra/mcp.yml` (MCP servers).
2. Copy [`examples/hub.example.yml`](examples/hub.example.yml) to `hub.yml` (port, data folder, Brains repo, allowed GitHub owners).
3. `npm start`, open http://127.0.0.1:8787, then **Machines → Ajouter une machine**, and follow the wizard.
4. First real check on each machine: `claude -p "reply ok" --output-format json` must work over non-interactive SSH.

<details>
<summary><b>Example workflow</b> (<code>examples/brains/projects/demo/pipelines/feature-standard.yml</code>)</summary>

```yaml
name: feature-standard
repo: demo
steps:
  - { id: task,   type: input }
  - { id: build,  type: agent,  role: build, node_cap: build, push: true, tools: ["Edit", "Write", "Bash(git *)"] }
  - { id: test,   type: agent,  role: qa,    node_cap: qa,    verdict: .hub/verdict.json, tools: ["Read", "Bash(npm test)"] }
  - { id: scan,   type: script, script: scan, node_cap: qa }
  - { id: review, type: gate }
  - { id: ship,   type: command, command: ship }
edges:
  - { from: task,   to: build,  label: "Implement the task.", handoff: { task: true } }
  - { from: build,  to: test,   label: "Test the changed flow. Write .hub/verdict.json.", handoff: { summary: true } }
  - { from: test,   to: build,  when: fail, label: "Tests fail: {{from.test.summary}}", max: 3, then: stuck }
  - { from: test,   to: scan,   when: pass, label: "Look for secrets in the diff." }
  - { from: scan,   to: review, when: pass }
  - { from: review, to: ship,   when: ok }
  - { from: review, to: build,  when: fix, label: "Change requested: {{human.comment}}", max: 2, then: stuck }
```

</details>

CLI: `npm run hubctl -- serve | demo | validate <pipeline.yml> | setup <machine> | run <node> "<prompt>" | status [id] | tail <id>`.

## Project layout

| Path | What's inside |
|---|---|
| [`src/`](src) | The hub: HTTP API and SSE, workflow engine, runs, SSH transport, setup wizard, MCP sync, VS Code / Obsidian / GitHub integrations |
| [`web/`](web) | The UI: plain ES modules and CSS, with no framework and no bundler |
| [`node/`](node) | Scripts installed on each machine (`entry.sh` whitelist, `run.sh`, `clone.sh`, `health.sh`…), the MCP servers, the Docker VM cleanup (`docker-host.sh`) and the test browser image (`browser/`) |
| [`examples/`](examples) | A sample hub config and a sample Brains (roles, workflows, machines, MCP) |
| [`lab/`](lab) | A local lab: a fake GitHub and a Docker machine (Docker Compose), plus OrbStack VMs for a second machine and for the shared Docker VM |
| [`test/`](test) | About 245 tests: engine, API, node scripts, setup, and the UI in a real Chrome (Playwright), with a stub `claude` |

## Development

```bash
npm test             # full suite (~5 min), including UI tests in Chrome if one is installed
npm run test:fast    # without the browser tests
npm run typecheck
```

The `lab/` folder brings up real machines locally (`lab/up.sh`): a Docker container and an OrbStack VM, both with real
Claude Code, plus a fake GitHub. Each machine needs its own `claude login`, done from the hub's UI.

## Status and roadmap

**Works today**, in the local lab with real Claude Code: multi-machine workflows, questions, permissions and review
gates, crash recovery, setup wizard, MCP sync, workspaces, VS Code in the browser, Brains with Obsidian, and GitHub per machine.

**New, less tested:** teams of agents, Plane, the shared Docker VM and the live test browser. They are covered by the test
suite (stub `claude`, fake Plane API, fake `docker`). The Docker VM and the test browser were also checked on a real VM
(real Docker, Chromium and Playwright MCP), but not yet driven by real Claude sessions.

**Not done yet:**

- Deployment beyond the local lab (remote servers, several users) is untested.
- The UI is French only; English is planned.
- Installation still takes a few manual steps, and the docs are incomplete.
- The formats (workflow YAML, Brains layout, API) are not stable yet.

## Contributing

The project is at an early stage. Issues with ideas, questions or bug reports are very welcome. For larger changes,
please open an issue first so we can discuss the direction.

## License

[GNU AGPL-3.0](LICENSE). You can use, study, modify and share it. If you run a modified version as a network
service, you must publish your changes under the same license.

<sub>SyS Hub is an independent project. It is not affiliated with or endorsed by Anthropic. Claude and Claude Code are
products of Anthropic. Each machine uses its owner's own Claude Code login, under Anthropic's terms.</sub>
