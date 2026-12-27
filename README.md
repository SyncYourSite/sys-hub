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
review → ship), across **your own machines**, over SSH. A **cockpit** shows your team of agents at work in their Claude
Code terminals: you answer their questions, approve or refuse what they ask to do, follow each task on a board linked to
its Git branch, and review the result before anything ships.

The hub itself never holds a Claude account or your admin SSH key. The only GitHub token it may keep is optional and read-only: it lists your repositories in « Ajouter un projet ».

> [!WARNING]
> **This project is under active development and is not finished.** It works end to end in a local lab, but it is
> not production-ready. The YAML formats, the API and the UI can still change without notice. The interface is
> currently in **French only**. Feedback and issues are welcome; please don't rely on it for critical work yet.

<p align="center">
  <img src="docs/screenshots/cockpit.png" alt="The cockpit: the team on the left, Claude Code terminals in the middle, the servers and workflows on the right, tasks, code and Git tree at the bottom" width="100%">
  <br><sub>The cockpit of a project. A manager split the request, two devs code in parallel, and Dev 1 asks a question: its terminal has an amber dashed border until you answer.</sub>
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

### The cockpit: your team at work, on one screen

- **One screen per project.** On the left, your team: the **DEV** team (a manager and N devs), **TEST**, **SECURITY** and
  the **hosted apps**. In the middle, their Claude Code terminals. On the right, the servers and what runs on each, and
  the steps of every workflow in progress. At the bottom, the tasks, the file an agent is editing, and the Git tree.
- **Terminals that look like Claude Code**: the same tool lines (`Write(client/login.html)`, `Bash(git status)`), the
  same red and green diffs, and the status line (`✻ Modifie login.html… (12 s)`). Answer a question or allow a command
  right there, write to the agent, stop it, or close, minimize and maximize windows like on a Mac.
- **Tidy by itself.** A finished agent's terminal closes a few seconds after it ends (*Keep* holds it open, and closed
  windows stay one click away). When several tasks run at once, each task has its own colour and name, and its
  terminals are grouped under it. Every panel (tasks, code, Git, workflow) can be minimized, maximized or hidden too,
  and the layout is kept per project.
- **You always know who uses what.** Each agent shows the file, command or tool it is using, live, in its terminal, in
  the sidebar and on the server map. An agent that waits for you gets an **amber dashed border** everywhere; red
  is kept for failures.
- **Hosted apps, live.** Each app in the sidebar says whether it is online, starting or stopped, which agent or review
  uses it, and its CPU and memory. Click it to see its containers, ports and owners, and to stop them.
- **One context per project.** Switching project saves the project's context (open tasks, team, your notes) into the
  Brains, by itself. The project's agents receive it in their prompt.
- **Sessions reused within a project.** A new task in the same project continues a copy of a recent, still small Claude
  session of the same role on the same machine (`--fork-session`), so the agent starts with the project in mind.
  The terminal shows *↻ contexte*. Another project always gets its own sessions, and a project setting turns it off.

### Tasks linked to workflows and Git

- A board in the style of Plane or ClickUp: *To do → In progress → In test → To review → Done*. Each card shows which
  agent works on it and on which server, its cover image, and how many attachments and comments it has.
- **Drag and drop**, with the mouse, a finger or the keyboard, on the board and in the cockpit. Dropping a task in
  *In progress* offers to launch its workflow, and a task whose workflow is running can't be moved against it.
- **A task panel that says what to do**: one sentence at the top (« À toi de relire : l'équipe a fini… »), its
  properties, the workflow's steps, its branch and whether it is pushed, its subtasks and its **attachments**
  (drop, paste or browse images).
- **Discussion**: comment on a task with text and screenshots (paste them with Cmd+V), and send a message to the agent
  working on it, or ask for a correction, from the same place. The activity shows your comments, the agents' replies
  and every status change.
- **Launch a task with a workflow**: its card then moves by itself. It goes to *In test* during the test or security
  step, to *To review* at your review gate, and to *Done* when the workflow ends. A team's tasks appear as subtasks.
- **Git, simply**: each task has its branch. Create it, look at the changes, commit what an agent left, push, and open a
  pull request with the machine's GitHub account. Nobody pushes directly to `main`. Once you validate the review, the
  workflow's `ship` step opens the pull request by itself, in the project's repository and in each linked repository the
  task changed, and their links appear in the task's activity. If GitHub refuses, the workflow stops on `ship` with the
  reason, and « Relancer » tries again.
- **Branches kept in sync by the hub**: before the test, the review and the delivery, the task's branch first takes its
  up-to-date base branch, in each repository. An open pull request is also kept up to date (checked every 10 minutes) when
  another task is merged. If Git cannot merge on its own, the hub gives the conflict to an agent, then the test and your
  review run again. After 3 failed attempts, the workflow stops and names the files.
- **Full or quick correction**: at the review, *Demander une correction* runs the rest of the workflow again; *Correction
  rapide* gives it to the dev alone, then hands you the application to test right away.
- **A Git graph like VS Code's**: compact lanes, branch labels, and what is **on origin** (☁) or **not pushed yet**
  (↑, with the machine that holds it). A branch that only exists on an agent's machine can be pushed from there in one
  click.

<p align="center"><img src="docs/screenshots/task-detail.png" alt="A task: its properties, the workflow's steps, its attachments, and the discussion with a screenshot" width="100%"></p>
<p align="center"><img src="docs/screenshots/git-graph.png" alt="The Git graph: what is on origin and what is not pushed yet" width="49%"> <img src="docs/screenshots/git-diff.png" alt="The changes of a branch, before the pull request" width="49%"></p>

### Project settings: servers, skills, tools

- Per project (`projects/<project>/team.yml` in the Brains): the servers of the DEV team and **how many devs work in
  parallel**, the manager, the **skill** (role) of each team, and extra tools and MCP for each team. Then the TEST and
  SECURITY teams, and the **hosting** servers, in *Test & Host* mode (testers and containers) or *Host only*, with one
  server per app.
- **MCP per server**: a table to install or remove each MCP on each machine, plus ready-made ones (Xcode, iOS Simulator,
  Playwright, Context7). A team only gets an MCP on the servers where it is installed.
- **A project on several repositories** (a back end and its front end, say): add **linked repositories** to the project
  (when you add it, or in its settings). Every agent gets them next to the project's repository, on the same task branch;
  commit, push, team merges and pull requests cover each repository that has changes, and the Git panel switches between
  them. A linked repository the task did not touch gets no empty branch.
- **Your base branch, not `main`**: each repository starts from its default branch on GitHub (`dev`, `main`…). In the
  project settings you can pick another one from its branches (`v3`, say), for the project's repository and for each
  linked repository, and a task can pick its own. Work branches start from it and pull requests target it.
- **Skip steps for one task**: the « Étapes » row of a task's panel lists its workflow's steps. Untick Test and Security,
  for example, to test the application yourself at review. The choice stays on the task for its next launches; during a
  launch, it applies to the steps that have not started yet.
- **Model and effort for one task**: « Modèle » and « Effort », in the new-task window and in a task's panel, pick the
  Claude model (Sonnet, Opus, Fable, Haiku) and the effort level (low to max) of all its agents. They come before the ones
  set in the workflow's steps. The choice stays on the task; during a launch, it applies to the agents that have not started
  yet and to the ones you relaunch. Left on « Comme le workflow », nothing changes.
- **Which model exactly**: a short name such as « Opus » follows the Claude Code version of the machine, so the menu says
  which version it gives right now (« Opus 5.5 »). You can also pick a precise version (`claude-opus-5-6`); if a machine's
  Claude Code is too old for it, the hub says which one to update. The exact model each session really ran on, as reported
  by Claude Code, is shown on its terminal, its console, its workflow step and the task.
- **Quick launch for a small task**: « Rapide », next to « Lancer », gives the whole request to a single dev, then to your
  review. The manager, the test and the security steps are skipped (a check stays when no human review follows it), the
  brief is short and the effort is `medium` at most. The next launch of the task is a normal one again.
- **The review app builds during the test**: as soon as the test step starts (and if nothing changes the code before the
  review), the hub starts the branch's application. The browser tester is told to test that one instead of building a
  second copy. When the review opens, it is already running. If a fix changes the code in between, it is stopped and a
  new one starts with the next test. If the tester leaves its own application (below), that one is used and the hub's is
  stopped.
- **The review reuses the tested application**: when the tester leaves the application running on the Docker VM (front
  end, API, database…) and gives its address in `.hub/review.json` (`"app": "http://<VM>:<port>"`), the review opens
  that one, rebuilding nothing, as long as the code has not changed since the test and it answers. Otherwise the hub
  starts the branch's application as before.
- **Live build log**: the review app's console and the review's « Application à tester » card show its build output
  (docker compose), refreshed every 3 s. After a failure it stays readable.
- **A project's review recipe**: the Brains file `projects/<project>/review.compose.yaml` describes the whole application
  (front end, API from linked repositories, database, demo data). When the hub starts the branch's application for a
  review, it uses it: every service with `ports` is published on the Docker VM's address, on a port that stays the same
  from one review of the project to the next, and the file gets `HUB_DOCKER_ADDR`, `HUB_PORT_<SERVICE>`, `HUB_REPO_<REPOSITORY>` (linked ones included) and
  `HUB_SECRET`, for example `NEXT_PUBLIC_API_BASE_URL: http://${HUB_DOCKER_ADDR}:${HUB_PORT_API}/api`.
  `x-hub-open: <service>` says which service to open. Everything is removed from the VM once the review is decided.
  Keep `HUB_SECRET` out of `build.args`: it changes at every review, so Docker would rebuild the whole image each time
  (use a fixed value there, the real one in `environment`). The hub warns when a saved recipe does it.
  Unchanged parts are not rebuilt from one review to the next (stable ports, last image of each service kept on the VM,
  build cache kept 7 days while the disk has room); a front end needs a rebuild only when its own code changes, and a
  Next.js one keeps its build cache (types already checked, code already compiled) without changing your Dockerfile.
- **Your Mac as an iOS worker**: a 5-step guide adds your Mac with the `build` and `ios` capabilities, so agents can build
  with Xcode and drive the iOS Simulator.

<p align="center"><img src="docs/screenshots/settings.png" alt="Project settings: DEV and TEST teams, servers, skills and tools" width="100%"></p>

### Workflows you can read

- A workflow is a small YAML file: **steps** (`input`, `agent`, `script`, `gate`, `command`) linked by **arrows**
  that carry the mission given to the next agent (`{{task}}`, `{{from.build.summary}}`, `{{human.comment}}`, `{{base}}`…).
- Arrows can branch on the result (`pass`, `fail`, `ok`, `fix`). Loops must declare a `max`: an agent can't loop forever.
- A visual editor (form, YAML or graph). A Claude session can also **propose** a workflow from a goal you describe.
  You review it, and nothing is written until you approve.
- The test verdict comes from a file the agent writes (`.hub/verdict.json`), not from guessing its prose.
- **Effort per step**: next to the Claude model, each agent step and each team picks an effort level (`effort: low`,
  `medium`, `high`, `xhigh` or `max`, passed to `claude --effort`). Empty: the account's own. It needs a recent Claude
  Code on the machine; an older one refuses to start the session and says why.
- **Skip a step while it runs**: « Passer cette étape » (task panel and workflow graph) stops the agent of a running
  agent or script step, or lifts a stop at a step, and the workflow goes on as if the step had passed. What the agent
  already committed stays. A review is approved, not skipped.
- **Project knowledge**: give an agent step `knowledge: true` (the editor's « Met à jour la connaissance du projet » box) and, on
  top of its mission, the agent rewrites `.hub/knowledge.md`: architecture, where things are, commands, conventions,
  pitfalls. The hub masks secrets, keeps it pending and shows it at the next human review; it is saved to the Brains
  (`projects/<project>/knowledge.md`) only if you approve with its box ticked. Every agent of the project then gets it,
  as data. A workflow with such a step must have a review after it.
- **Common workflows**: write a workflow once (in the Brains, `global/pipelines/`) and every project can launch it. It
  works on the project you pick at launch: its repository, its team settings and its servers. A project's own workflows
  keep working as before; a name is used only once, so the launches of two workflows never mix.

<p align="center"><img src="docs/screenshots/workflow-question.png" alt="A workflow running: the build agent asks a question and waits for your answer" width="49%"> <img src="docs/screenshots/workflow-editor.png" alt="The workflow editor" width="49%"></p>

### Humans stay in the loop

- **Questions**: when an agent needs a decision, it asks you (`.hub/question.json`) and pauses. You answer from the UI, and its session resumes.
- **Auto mode**: agents run their own commands (git, installs, tests, Docker) with Claude Code's auto mode, which blocks
  what is dangerous. They ask you only when the request is unclear or the choice matters. Publishing stays with the hub: an
  agent does not push branches or merge pull requests, unless its step gives it that right. It needs Claude Code 2.1.345 or
  later on the machine. In *Réglages du projet → Autonomie des agents*, you can go back to a list of commands per step.
- **Permissions**: each agent is told from the start which commands it may run. When one is refused and the agent still
  delivers its work (its commits with nothing left out, its verdict, its task list), the workflow goes on, and the refusal
  stays in the journal. Otherwise it becomes an approval request: *Allow and resume* adds the rule and continues the
  session. When an agent asks a question after a refusal, your answer can grant what was refused, or not. On a step,
  `on_denied: pause` always asks you, and `on_denied: ignore` never does.
- **Screenshots in your feedback**: paste or drop images in a review comment, an answer or a message to an agent. The
  agent receives them as files it can open. A correction always goes back to an agent (the manager, for a team), and the
  task moves back to *In progress* at once.
- **Review gates, with the app ready**: every review starts the branch's app in a container on the project's *Test & Host* Docker VM, with nothing to configure (`preview: false` turns it off). The review gives you its link, relayed by the hub on a port of its own (`127.0.0.1`, or the published relay ports in a container), next to the checklist written by the agent. Then you approve or ask for changes.
- **An observer while you test**: through that link, the hub notes JavaScript errors, failed requests and your clicks (never what you type), with screenshots of the tab once you allow them. Each problem becomes a task in one click, with the page, the steps that led to it, the error and the screenshots. *Analyze with an agent* sends a Claude agent to find the cause in the code and complete the task. It uses your Claude usage, so it only runs when you click.
- **Inbox and alerts**: one place lists everything that is waiting for you, grouped by task, in plain words.

<p align="center"><img src="docs/screenshots/review-observer.png" alt="A review: the app to test, running on the Docker VM, and the observer's findings, each one ready to become a task with its screenshots" width="100%"></p>

### Debug mode: test the application from A to Z

- **The whole application, with nothing really sent**: pick a branch, and the hub starts its containers on the Docker VM
  with simulated services next to them: Mollie payments, Cal.com bookings, e-mail, WhatsApp, S3 files and Didit identity
  checks. To try a real test account, switch a service to *Réel* and add your ENV variables: they stay on the hub, which
  never shows them again and refuses production keys (`live_…`).
- **Test data and accounts, ready to use**: when the project's review recipe creates starting data (`SEED_…` variables),
  choose a full or a light set. The *Comptes* tab lists the demo accounts found in the application's logs, and signs the
  test browser in with one click. With the full set, the hub also makes a few payments, an IBAN and a withdrawal.
- **A test mailbox**: every e-mail the application sends arrives in *Simulateurs › E-mails*, sorted by recipient and shown
  as its recipient would see it. Its links open in the test browser.
- **Payments, clinic by clinic**: you decide whether each Mollie payment goes through, is refused, expires or is refunded,
  and the application is told as Mollie would do it. If the application has a wallet administration API the hub
  knows, you see what each clinic received and can withdraw, and you verify or refuse its IBAN and its withdrawals. Valid
  and wrong test IBANs are ready to copy.
- **Bookings**: the simulated Cal.com accepts bookings, or refuses them the way the real one does (e-mail address refused,
  slot taken, service down), to check what the application does then. You can also cancel a booking from Cal.com.
- **A browser shared with an assistant**: it is shown in the hub, in desktop, iPad or iPhone size. In desktop size it
  fills the free space and follows your window. The assistant sees the same page as you. Ask it what to test, or to do it
  for you: it takes control of the screen, and *Reprendre la main* stops it at once.
- **Everything is watched**: the hub records JavaScript errors, failed or slow requests, container errors and your actions
  (never what you type). Claude explains each problem, and also looks at the screen to spot what raises no error, such as a
  wrong price. *En continu* uses the most Claude usage; pick *À chaque erreur* (on each error) or *Sur demande* (on request)
  to save it.
- **A bug list on the side**: each problem arrives with its screenshot and the steps to reproduce it. Turn it into a task in
  one click, ignore it, or add your own, with screenshots pasted with Cmd+V: they follow the task. *2e fenêtre* moves this
  panel to another screen.
- The session stops when you click *Arrêter*, or by itself after 45 minutes with nobody there. The project needs a *Test &
  Host* Docker VM.

<p align="center"><img src="docs/screenshots/debug-mode.png" alt="Debug mode: the application in the shared browser, with the problems found on the side, each one ready to become a task" width="100%"></p>

<p align="center"><img src="docs/screenshots/debug-payments.png" alt="Debug mode, payments: what each clinic received and can withdraw, its IBAN to verify and its withdrawal to approve" width="100%"></p>

### PHP and Laravel projects

- **Nothing to set up**: the hub recognises a Laravel application (`artisan` next to a `composer.json` that requires
  `laravel/framework`, at the root or up to two folders down) and a plain PHP site (`index.php` or `public/index.php`).
  The review and debug mode start it on the Docker VM, with its database next to it.
- **How it is started**, in this order: the project's review recipe, its own compose file, its `Dockerfile`, and otherwise
  an image the hub builds: the PHP version and extensions `composer.json` asks for, Composer, the front end (Vite) and a
  queue worker. A compose file that mounts the code from a folder (Sail, php-fpm behind nginx) cannot run on another
  machine: the hub's image replaces it, with the same database (MySQL, MariaDB, PostgreSQL or SQLite) and Redis.
- **A new database each time**: migrations, then the project's seeders. In debug mode, *Base vide* skips the seeders. The
  demo accounts found are shown in the console and in the *Comptes* tab.
- **Never your real data**: the `.env` of the review is a test one. The database, Redis and mail servers it names are
  replaced and production keys (`live_…`) are emptied, even when a `.env` was committed by mistake. Other values are
  kept: do not commit real secrets.
- **The project's own encryption keys**: a key that `config/` reads without a default (`APPLICATION_HASH_KEY`…) gets a test value.
  For any other required variable, put a test value in `.env.example`: the review starts from that file.
- **Debug mode**: e-mail, S3 files and Mollie go to the simulators under Laravel's own variable names. A simulated service
  written with its real address in the code (`https://api.mollie.com`) is redirected too: on the session's network, that
  name leads to the simulators, with a certificate made for the session. Your code and PHP are not changed. Other outside
  services stay real, and calls to them from PHP are not listed (from Node they are).
- **PHP for the agents**: when a PHP project is cloned on a machine, the hub installs PHP and Composer there with its own
  SSH key, without a password or administrator rights: the distribution's signed packages, unpacked in `~/hub/php`. A PHP
  already on the machine is used first. Debian and Ubuntu only. `touch ~/hub/no-php` forbids it.
- **Limits**: PHP 8 only, and Docker Compose 2.23.1 or later on the machine that starts the application in debug mode.

### Live, everywhere

- **Activity**: one journal, streamed live (SSE). It records every command sent to a machine, every agent line, every question and every refusal.
- **Workspaces**: each run gets its own Git worktree. Small robot avatars show who is working, who is waiting and who failed. Each one shows its last action, in plain words.
- **Crash recovery**: if the hub restarts, it picks runs and workflows up where they were.

<p align="center"><img src="docs/screenshots/workspaces.png" alt="Workspaces: one card per agent copy of the code" width="100%"></p>

### Your machines, set up for you

- A **setup wizard** prepares each machine over SSH: a dedicated `agent` user, a restricted key, the node scripts, the tools, the repos, MCP and a health check.
- **An admin password once, never again**: once a machine is installed, the hub keeps its own scripts up to date there with its
  restricted SSH key, by itself after each new version. « Serveurs » shows where each machine stands.
- It **stops on what must stay human**: confirming the SSH fingerprint, adding the deploy key, and `claude login` on the machine.
  Run it again and it resumes where it stopped.
- **MCP configured once, applied everywhere**: you set your MCP servers on the hub. Each machine receives them, keeps the final say (`mcp.allow`), and is flagged if it drifts.
- **GitHub per machine**: connect a GitHub account on a machine with the device-code flow from the UI. The token stays on that machine.
  If the machine has no Git identity yet, the account gives it one for its commits (its name and GitHub `noreply`
  address). With no account either, commits are signed `sys-hub`. The machine card shows the identity in use.
- **Delete a task with its branch**: the bin on a card or on the task page. The window first says what is lost (commits not
  merged yet). Its workflow and agents stop, then its branches go, on the remote and on every machine, unless something else
  needs them: another task or workflow, an open pull request, debug mode, a base branch. A branch the hub did not create stays.
- **Delete branches from the Git panel**: the bin in the panel lets you tick several branches; a branch's own window has the
  same button. You first see the commits each one would lose. They go on the remote and on the machines, with their agent
  workspaces, and their tasks stay on the board. A branch stays, with the reason, when a workflow or a session still uses it,
  when it is a base branch, or when a pull request is open from it or into it.
- **Delete a project, safely**: the hub lists what goes (tasks, workflows, settings, memory, hosted apps, the copies on
  the servers) and warns about branches that are not pushed yet, server by server. You type the project's name to
  confirm. The GitHub repository is never touched, and the Brains keep the history.

### Tools around the agents

- **VS Code in the browser** (openvscode-server, relayed by the hub): open any agent's copy of the code. The Claude chat in VS Code can launch the selected workflow, or talk directly to one agent.
- **Brains**: a Git repository of shared context, holding agent roles, workflows, infrastructure and project notes. Only the hub writes to it, after your review. You can browse and edit it in **Obsidian**, which runs in its own container. Changes appear as a diff to publish or discard. A skill, role or workflow pushed to GitHub from another computer reaches the hub on its own (every two minutes), then your machines.

<p align="center"><img src="docs/screenshots/activity.png" alt="The live activity feed" width="49%"> <img src="docs/screenshots/light-theme.png" alt="Light theme" width="49%"></p>

### Teams of agents

- A `team` step: a **manager** agent splits the request into tasks (`.hub/tasks.json`), and up to N **dev** agents work on them at the same time, each on its own branch.
  N comes from the project settings (*devs in parallel*), and the devs only run on the team's servers.
  When every task is done, the hub merges the branches into the workflow's branch. On a conflict, the workflow follows its `fail` arrow (for example back to the manager); without one, the hub gives the conflict to an agent.
- One card per task, with a robot per dev: who works on what, who waits for a free machine, who asks you a question.
- **Plane** (optional): connect a [Plane](https://plane.so/open-source) project in *Connections*. When you launch a workflow, pick open work items: the manager receives them, the task cards link to them, and the hub moves them to *In progress* and *Done* and comments as the work advances.

<p align="center"><img src="docs/screenshots/team.png" alt="A team: the manager's tasks, one dev per task" width="100%"></p>

### A shared Docker VM, cleaned up for you

- Add a machine with the single capability `docker`. The wizard installs Docker, compose and a cleanup timer.
  Agents on the dev machines run `docker compose` there (`DOCKER_HOST=ssh://…`), each machine with its own key, limited to `docker system dial-stdio`.
- Every container belongs to its workflow (`COMPOSE_PROJECT_NAME=hub-<workflow>`, or a `syshub.owner` label). Every minute the hub sends the list of workflows still running.
  A container that no agent uses anymore is stopped and removed after a grace period, with its networks and volumes. If the hub goes silent, only very old containers are removed.
- *Infrastructure* shows the VM's containers live, grouped by workflow: they appear and disappear as agents start and stop them, with CPU and memory every second and the latest changes. It also shows the cleanup log, and lets you give or remove each machine's access (the hub installs the docker client if it is missing).
  Installing the docker client needs sudo: tick « Donner l'accès à la VM Docker » in the machine's installation instead,
  and the admin password you give there is used once, for the installation and the access.
- Each machine reports whether it can use a Docker VM: a review or a debug session starts on the first machine of the project
  that can, so one machine with access is enough. A PHP application is never served without a container.
  An agent on a machine without access knows it: the hub starts the application for the review, so it has no key to ask you for.
- Several Docker VMs: each agent machine uses one, chosen in *Infrastructure* (its test containers, test browser and review apps run there).
  To run the tests' containers on a test machine and keep another server for hosting only: add the test machine a second time,
  same address, another user (`agentdocker`), with the single capability `docker`; give the test machine access to it; then in the project
  settings, set it to *Test & Host* and the hosting server to *Host only*.

### A test browser you can watch live

- An agent step with `browser: true` gets its own Chromium, in a container on the Docker VM, driven through Playwright MCP.
- You watch the same browser live in the hub. Click *Take control* to click and type in it yourself.
- The browser belongs to the workflow, so the same cleanup removes it.
- Once nothing uses it, it stops sooner: 2 minutes after its session ends, unless a session that takes it over (an answer, a retry) is running or waiting for your answer, or you are watching it.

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
4. **Code only travels through Git branches** (`hub/<task-name>-<id>`): the tester checks out exactly what the builder committed.
5. The engine follows the arrows according to the verdicts, and stops at gates and questions until you act.

## Security model

| Principle | How |
|---|---|
| No central credentials | The hub stores no Claude account and no admin key. Each machine keeps its own `claude` login, done by you, and its own Git access. An admin password or key given in the setup wizard stays in memory for the setup only. One optional exception: a read-only GitHub token to list your repositories, kept in the hub's data (mode 600), never sent back to the page or to the machines. |
| One restricted key per machine | `restrict,command="~/hub/bin/entry.sh"`: no shell, no port forwarding, only whitelisted commands, checked twice (hub, then machine). One of them replaces the hub's own scripts (`scripts-update`), so whoever holds this key can run code as the `agent` user, never as root. The machine checks the archive first (script files only, complete, readable). To forbid it on a machine: `touch ~/hub/no-update` there; updates then ask for an administrator again. |
| Code goes through Git | Agents work in worktrees and commit. The hub pushes `hub/*` branches, and nothing is copied around by hand. |
| Agents never write the Brains | Shared context changes only through the hub, after a human review. Skills found on the internet stay in quarantine. |
| Hardened local API | JSON only, Origin check, optional token compared in constant time, 1 MB body limit, strict CSP (`default-src 'self'`, no inline script or style). Agent output is always rendered as text. |
| Secrets are masked | Detected secrets (API keys, tokens, private keys) are masked before anything is stored or displayed. |
| Local by default | The hub refuses to listen outside `127.0.0.1` without `HUB_TOKEN`. VS Code and Obsidian are relayed with a per-session token. |
| Narrow Docker access | A dev machine's key on the Docker VM can only run `docker system dial-stdio`, and the machine checks the VM fingerprint confirmed in the hub. The hub's key there only runs the whitelisted cleanup and browser commands. |
| Review apps stay inside the VM | The branch's app runs in a container with no published port. The hub reaches it with a whitelisted `docker-http` command, only for containers it labelled. A Docker VM can opt in to publishing review apps on its own address (a relay container on a port Docker picks, removed with the app): then they are reachable without a token from your network during the review. Compose files are cleaned first: no published port, bind mount, privileged mode, host network or other stack's container. |
| The tested page is untrusted | Events and screenshots sent by the page under review are limited in size and rate, cleaned, kept as text or checked images, and never executed. What you type is never recorded. |
| The live browser stays local | Its viewer listens only inside its container. The hub relays it on a port of its own (`127.0.0.1`, or the published relay ports in a container), and each request carries a per-browser token. |
| Relays never share the hub's address | VS Code, a review's app and the live browser each open on their own port, so code written by agents never runs at the hub's address. In a container, a review's app also needs a secret from the hub's link (then a cookie). |
| The Plane key stays on the hub | Stored with mode 600, never logged and never sent to the UI. Text coming from Plane is given to agents as quoted data, not as instructions. |

## Quick start (demo, no account needed)

Requirements: **Node.js ≥ 22.18** (TypeScript runs as is, with no build step), **Git** and **jq**.

```bash
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
npm install        # yaml, typescript, playwright-core (no browser download)
npm run demo       # simulated agents, real Git repos, live UI
```

Open the printed address. The **cockpit** shows the demo team at work: a dev asks you a question
(« Quelle couleur pour le bouton d'envoi ? ») while a manager and two devs build a customer area. Answer it in the
terminal, and the work flows to `test` and `scan`, then stops at your review. The **Tâches** page shows the same work as
cards, and **Réglages du projet** the team and its servers.
The demo uses a stub instead of Claude: it calls no API and costs nothing.

**With Docker instead**, nothing to install but Docker: `docker compose -f compose.demo.yaml up --build`, then open
http://127.0.0.1:8799.

## Using it for real

1. Create a **Brains** folder (see [`examples/brains/`](examples/brains)):
   `global/claude/roles/*.md` (agent roles), `projects/<project>/pipelines/*.yml` (workflows),
   `infra/nodes.yml` (machines), `infra/mcp.yml` (MCP servers).
2. Copy [`examples/hub.example.yml`](examples/hub.example.yml) to `hub.yml` (port, data folder, Brains repo, allowed GitHub owners).
3. `npm start`, open http://127.0.0.1:8787, then **Machines → Ajouter une machine**, and follow the wizard.
4. First real check on each machine: `claude -p "reply ok" --output-format json` must work over non-interactive SSH.

**To deploy the hub with Docker Compose** (volumes for the data, the Brains and the keys, a required token, `127.0.0.1`
only, HTTPS through Caddy for remote access, backups), follow [docs/deploy.md](docs/deploy.md).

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
  - { from: review, to: build,  when: fix, label: "Change requested: {{human.comment}}" }   # no limit: you decide each time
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
| [`test/`](test) | About 600 tests: engine, API, node scripts, setup, and the UI in a real Chrome (Playwright), with a stub `claude` |
| [`Dockerfile`](Dockerfile), [`compose.yaml`](compose.yaml) | The hub's image and its Docker Compose deployment ([docs/deploy.md](docs/deploy.md)), plus [`compose.demo.yaml`](compose.demo.yaml) for the demo |

## Development

```bash
npm test             # full suite (~20 min), including UI tests in Chrome if one is installed
npm run test:fast    # without the browser tests
npm run typecheck
```

The `lab/` folder brings up real machines locally (`lab/up.sh`): a Docker container and an OrbStack VM, both with real
Claude Code, plus a fake GitHub. Each machine needs its own `claude login`, done from the hub's UI.

## Status and roadmap

**Works today**, in the local lab with real Claude Code: multi-machine workflows, questions, permissions and review
gates, crash recovery, setup wizard, MCP sync, workspaces, VS Code in the browser, Brains with Obsidian, and GitHub per machine.

**New, less tested:** the cockpit, the task board linked to Git, the project settings (servers, skills, MCP per team),
the Mac as an iOS worker, teams of agents, Plane, the shared Docker VM and the live test browser. Newest: task
discussions with images, drag and drop, the Git graph, session reuse, project deletion and the Docker Compose deployment. They are covered by the test
suite (stub `claude`, fake Plane API, fake `docker`). The Docker VM and the test browser were also checked on a real VM
(real Docker, Chromium and Playwright MCP), but not yet driven by real Claude sessions.

**Not done yet:**

- The Docker Compose deployment is new. Use with several users is untested.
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
