# Deploy SyS Hub with Docker Compose

[Français](deploy.fr.md)

This guide runs the hub in a container:

- your data, your Brains and the hub's keys live in Docker volumes, never in the image;
- the hub listens on `127.0.0.1` of your computer or server only;
- remote access goes through HTTPS, with a ready-made Caddy example;
- the demo runs with one command, without an account.

| File | What it is for |
|---|---|
| [`compose.yaml`](../compose.yaml) | The hub |
| [`compose.demo.yaml`](../compose.demo.yaml) | The demo, as a separate Compose project |
| [`.env.example`](../.env.example) | Your settings, copied to `.env`: the token, the ports, your Brains repository, your domain name |
| [`compose.override.example.yaml`](../compose.override.example.yaml) | Optional, copied to `compose.override.yaml`: HTTPS with Caddy, and your ssh-agent for the setup wizard |
| [`Dockerfile`](../Dockerfile) | The image: Node.js 26 LTS on Debian 12 slim, with git, the OpenSSH client, jq and tini |

## 1. What you need

- **Docker with the Compose plugin.** On a Mac, Docker Desktop or OrbStack. On Linux, Docker Engine with the `docker compose` plugin. Check with `docker compose version`: version 2.24 or newer.
- **Git**, to clone this repository.
- **openssl**, to generate the token. It is installed on macOS and on most Linux systems.
- **About 450 MB of disk** for the image. The hub itself uses little memory.

It runs on `amd64` and `arm64` machines, so Apple silicon works too.

## 2. Try the demo (one command, no account)

```sh
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
docker compose -f compose.demo.yaml up
```

The first time, Compose builds the image on your computer, which takes about a minute. Then open http://127.0.0.1:8799. Fake agents work on three fake machines, in the same image as the real hub. The demo needs no `.env` and no token, and nothing leaves the container.

- To stop it, press `Ctrl+C`. To remove it, run `docker compose -f compose.demo.yaml down`. Nothing is kept.
- If port 8799 is busy, run `DEMO_PORT_PUBLISHED=8800 docker compose -f compose.demo.yaml up`, then open http://127.0.0.1:8800.

The demo is a separate Compose project, `sys-hub-demo`. Its commands never touch your hub or the hub's volumes, even `down -v`. It also runs when your `.env` has no token yet.

The demo has no token, so its port is published on `127.0.0.1` only. Keep it that way.

## 3. Quick start: the hub

```sh
git clone https://github.com/SyncYourSite/sys-hub.git
cd sys-hub
(umask 077 && sed "s/^HUB_TOKEN=.*/HUB_TOKEN=$(openssl rand -hex 32)/" .env.example > .env)
docker compose up -d --build
docker compose ps
```

The `sed` line copies `.env.example` to `.env`. It fills in `HUB_TOKEN` with a random value, and only you can read the file. You can also do it by hand:

1. Run `cp .env.example .env && chmod 600 .env`.
2. Run `openssl rand -hex 32`.
3. Paste the result after `HUB_TOKEN=` in `.env`.

`--build` builds the image on your computer, from this folder: no image is published yet. The first build takes about a minute. Then wait until `docker compose ps` shows `healthy`.

Open http://127.0.0.1:8790. The page asks for the token:

1. It shows « Jeton requis » (token required).
2. Paste the token. `grep HUB_TOKEN .env` prints it.
3. Click « Entrer ».

The browser keeps the token for this tab only (`sessionStorage`). A new tab asks for it again. The token is never put in a cookie or in the address.

Good to know:

- In `docker compose logs hub`, the line `Hub prêt: http://0.0.0.0:8790` gives the address inside the container. From your computer, use http://127.0.0.1:8790, or the port you set in `HUB_PORT_PUBLISHED`.
- **The hub runs on a server?** Its port listens on the server's `127.0.0.1`. From your laptop, open an SSH tunnel with `ssh -L 8790:127.0.0.1:8790 you@server.example.com`, then open http://127.0.0.1:8790 on your laptop. To use HTTPS instead, see [section 8](#8-remote-access-over-https).
- **After you change `.env`,** run `docker compose up -d`. It re-creates the container with the new values; `docker compose restart` does not re-read `.env`.

## 4. First setup

The hub starts empty, with no machines and no Brains.

### 4.1 Your Brains repository

The Brains is a Git repository. It holds your agent roles, your workflows and the list of your machines (`infra/nodes.yml`). Start from [`examples/brains`](../examples/brains) and push it to a **private** repository, for example `acme/brains`.

The hub needs its own clone of the Brains, and it must be able to push to it. When you change something in the web page, for example when you add a machine, a workflow or a role, the hub commits the change. Your machines then pull it.

The other way round, what you push to GitHub from another computer (branch `main`) reaches the hub every two minutes, then each machine at its next health check. If the hub and GitHub changed the same file, the hub touches nothing: the **Activité** page names the file to sort out.

1. **Give the hub a key.** It is stored in the `hub-home` volume:

   ```sh
   docker compose exec hub ssh-keygen -t ed25519 -N "" -C sys-hub -f /home/node/.ssh/id_ed25519
   docker compose exec hub cat /home/node/.ssh/id_ed25519.pub
   ```

   On GitHub, add the public key to the repository: **Settings → Deploy keys → Add deploy key**. Tick **Allow write access**.

2. **Check github.com's host key.** Compare the fingerprint that this prints with [the one GitHub publishes](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints):

   ```sh
   docker compose exec hub sh -c 'ssh-keyscan -t ed25519 github.com >> ~/.ssh/known_hosts && ssh-keygen -lf ~/.ssh/known_hosts'
   ```

3. **Clone the Brains and restart the hub:**

   ```sh
   docker compose exec hub git clone git@github.com:acme/brains.git /brains
   docker compose restart hub
   ```

4. **Tell the hub where your Brains live.** In `.env`, set `HUB_BRAINS_REPO=git@github.com:acme/brains.git`, then run `docker compose up -d`.

   The setup wizard has each machine clone this repository with **its own** read-only deploy key. The hub never hands out a key.

### 4.2 Add your machines: the setup wizard

In the web page, open **Administration → Serveurs**, then click « Ajouter une machine » (add a machine).

The wizard logs in to the new machine **with an administrator account**. There are two ways to give it one:

- **In the page (simplest, especially on a server):** in the wizard's « Accès administrateur » section, choose « Mot de passe » (password) or « Clé privée » (private key), then the account (for example `root`). Add the sudo password if it is different. The hub keeps it **in memory only**: never in the database, on disk or in the logs. It forgets it when the setup ends, after 30 minutes unused, when the hub restarts, or when you click « Oublier ». A private key only goes through a temporary file (mode 600), deleted as soon as `ssh` ends.
- **Your ssh-agent**, shared with the container (see below).

Then it does the following:

1. It shows the machine's fingerprint, and you compare it.
2. It creates a user without rights for the agents.
3. It installs the hub's own restricted key. That key is stored in `/data/keys` and can only run the hub's scripts, and keep them up to date (as the agents' user, never as root).
4. It asks you to add the machine's deploy key on GitHub, and to log `claude` in on the machine.

The hub never stores your admin key.

To use your ssh-agent instead of the page, the container must see it while you add machines:

1. Run `cp compose.override.example.yaml compose.override.yaml`.
2. In `compose.override.yaml`, uncomment the `hub:` block of part 2. Keep the line that fits your system.
3. If you don't use HTTPS yet, delete the `caddy` service of part 1.
4. Run `docker compose up -d`.

The line to keep depends on your system:

- **Mac** (Docker Desktop or OrbStack): `/run/host-services/ssh-auth.sock:/run/ssh-agent.sock`. Your Mac's agent is shared as it is.
- **Linux:** `${SSH_AUTH_SOCK:?…}:/run/ssh-agent.sock`. Run `docker compose` from the shell that has your agent: your desktop session, or an `ssh -A` session to the server. Do not use `sudo`, which drops `SSH_AUTH_SOCK`.

  The container runs as uid 1000. If `id -u` does not print `1000`, give uid 1000 access to your agent for the time of the setup:

  ```sh
  setfacl -m u:1000:rw "$SSH_AUTH_SOCK"
  ```

To check, run `docker compose exec hub ssh-add -l`. It must list your admin key. If it says "The agent has no identities", run `ssh-add` on your computer.

When your machines are set up, comment the block out again and run `docker compose up -d`.

The same wizard also runs from a terminal:

```sh
docker compose exec hub hubctl setup web-1 --add --host web-1.example.com --admin-user admin
```

It stops each time you must act, and starts again where it stopped.

### 4.3 If your agent has no key, or you have no agent

**On a Mac,** an agent always runs, and Docker Desktop and OrbStack share that one. Add your admin key to it, then remove the key when your machines are set up:

```sh
ssh-add ~/.ssh/your_admin_key
# … add your machines …
ssh-add -d ~/.ssh/your_admin_key
```

On a Mac, do not start a new agent with `eval "$(ssh-agent -s)"`: the container does not see it.

**On Linux,** start an agent just for the setup, in the shell from which you run `docker compose`. Then stop it:

```sh
eval "$(ssh-agent -s)"
ssh-add ~/.ssh/your_admin_key
docker compose up -d        # with the Linux line of the agent block in compose.override.yaml
# … add your machines …
ssh-agent -k
```

`hubctl bootstrap --plan` prints a plan to prepare a machine fully by hand. That plan is written for a hub that runs directly on your computer: its commands do not work with the container. With the container, use the wizard.

### 4.4 Optional: `hub.yml`

Everything you need is in `.env`. Only one setting has no variable: the GitHub owners that your machines may clone (`github_owners`). To set it, create a `hub.yml` next to `compose.yaml` that contains only:

```yaml
github_owners: [acme]
```

Then mount the file in `compose.override.yaml`:

```yaml
services:
  hub:
    volumes:
      - ./hub.yml:/app/hub.yml:ro
```

In that `hub.yml`, do not set `data`, `brains`, `host`, `port` or `ssh.control_dir`: the container sets them. Git ignores `hub.yml`.

## 5. Day to day

| Command | What it does |
|---|---|
| `docker compose ps` | Shows the state and the health of the containers |
| `docker compose logs -f hub` | Follows the hub's log. Logs are rotated: 5 files of 10 MB |
| `docker compose exec hub hubctl status` | Lists the runs, using the hub's command-line tool inside the container |
| `docker compose stop` then `docker compose start` | Stops and starts the hub |
| `docker compose down` | Removes the container. **The volumes stay.** |

`docker compose down -v` **deletes the volumes**: your database, your Brains clone and the hub's keys. Use it only to erase everything.

**Edit or remove a machine:** « Modifier » and « Retirer… » buttons on its card (Serveurs). Capabilities and parallel sessions apply at once. A new address or port means the fingerprint and the setup are done again (it may be another machine). A new agents' user resumes the setup from its creation. « Retirer… » asks you to type the machine's name. It erases from the hub its restricted key, its fingerprint and its setup state, and lists the projects that used it. Nothing is erased on the machine: the commands to do it are shown afterwards. It is refused while a session runs there.

**Your machines' containers** are managed from the page: **Serveurs → Conteneurs** on a machine's card. It lists all the machine's Docker containers (state, ports, compose project, restart policy). You can start, stop, restart and remove them, change their restart policy and read their log. The containers of a running workflow are flagged, and removing asks for confirmation. Docker must run on the machine, and its unprivileged user (the agents' user) must be able to use it (`docker` group).

### Your GitHub repositories in « Ajouter un projet »

In **Connexions → Compte GitHub → Hub**, paste a read-only *fine-grained* GitHub token (GitHub → Settings → Developer settings → Fine-grained tokens: the repositories you want, "Metadata" read permission). You can also paste it right in « Ajouter un projet ». The hub only uses it to list your repositories: it keeps it in `/data/github/hub.json` (mode 600), never sends it back to the page, never writes it to the logs and never gives it to a machine. Machines always clone and push with their own access. « Déconnecter » erases it from the hub; revoke it on github.com too.

### Obsidian (Brains page)

The `obsidian` service of `compose.yaml` opens the Brains in Obsidian, in your browser. **Only the hub** can reach it: internal network, no published port, no internet access. The hub serves it under `/obsidian/` on its own address, after its token, so it goes through the same HTTPS or tunnel as the hub with nothing more to set up. The first start downloads the image (about 2.4 GB on disk).

- It needs about 1 GB of RAM. To leave it out: `OBSIDIAN_REPLICAS=0` in `.env`, then `docker compose up -d`.
- `OBSIDIAN_PASSWORD` (optional) adds a password between the hub and Obsidian.
- Obsidian is served on the hub's own address: install only plugins you trust.

## 6. Update

```sh
git pull
docker compose exec hub hubctl backup /data/backups/before-update-$(date +%F).sqlite
docker compose up -d --build
```

If the new version needs it, the hub upgrades its database when it starts.

The hub then updates its scripts on each machine by itself, with its own SSH key: no password, and agents at work finish normally. « Serveurs » shows « Scripts du hub : à jour ». A machine set up before this feature shows « anciens »: click « Mettre à jour les scripts » and give an administrator account one last time.

The Node base image is pinned. It moves forward when you `git pull`. Debian's security updates are installed when the image is built. Docker reuses the steps it has already built, so to get the newest updates, rebuild from scratch from time to time:

```sh
docker compose build --no-cache hub && docker compose up -d
```

## 7. Backup and restore

The hub keeps its state in three volumes. Their full names start with `sys-hub_`.

| Volume | Mounted at | What it holds |
|---|---|---|
| `hub-data` | `/data` | the SQLite database `hub.sqlite`, the hub's SSH key for each machine (`keys/`), the machines' host keys you confirmed (`known_hosts`), task files, uploads, `backups/` |
| `hub-brains` | `/brains` | the clone of your Brains repository |
| `hub-home` | `/home/node` | `.ssh/`: the Brains deploy key and github.com's host key |

### The database, while the hub runs

`hubctl backup` writes a consistent copy and checks it. It is safe while the hub works, and it never overwrites a file.

```sh
docker compose exec hub hubctl backup /data/backups/hub-$(date +%F).sqlite
mkdir -p -m 700 backups && docker compose cp hub:/data/backups/hub-$(date +%F).sqlite backups/
```

Never copy `hub.sqlite` directly while the hub runs: the copy could be broken.

To restore a database copy:

```sh
docker compose stop hub
docker compose run --rm --no-deps -T --entrypoint sh hub \
  -c 'cat > /data/hub.sqlite.new && mv /data/hub.sqlite.new /data/hub.sqlite && rm -f /data/hub.sqlite-wal /data/hub.sqlite-shm' \
  < backups/hub-2026-12-18.sqlite
docker compose start hub
```

### Everything: database, Brains and keys

Stop the hub for a few seconds, so that the copy is consistent:

```sh
docker compose stop hub
mkdir -p -m 700 backups
(umask 077 && docker compose run --rm --no-deps -T --entrypoint tar hub -czf - -C / data brains home/node > backups/sys-hub-$(date +%F).tgz)
docker compose start hub
```

To restore it, for example on a new server, first set up `.env` and run `docker compose up -d --build` once. Then:

```sh
docker compose stop hub
docker compose run --rm --no-deps -T --entrypoint sh hub \
  -c 'rm -f /data/hub.sqlite-wal /data/hub.sqlite-shm && tar -xzf - -C /' \
  < backups/sys-hub-2026-12-18.tgz
docker compose start hub
```

These backups contain secrets: the hub's keys to your machines and your Brains deploy key. Keep them private (`chmod 600`), and encrypt them if they leave the server. Git ignores the `backups/` folder.

## 8. Remote access over HTTPS

Never publish the hub's port on a public address: the token would travel in clear text. Put HTTPS in front of the hub with Caddy instead. Caddy gets a free Let's Encrypt certificate and renews it.

You need three things:

- a domain name that points to the server, for example `hub.example.com`;
- ports 80 and 443 open to the Internet;
- the same `compose.override.yaml` as in [4.2](#42-add-your-machines-the-setup-wizard).

Then:

1. In `.env`, set `HUB_DOMAIN=hub.example.com`.
2. Run `cp compose.override.example.yaml compose.override.yaml`, unless you already have one. Keep the `caddy` service.
3. Run `docker compose up -d`.

Open https://hub.example.com and enter the token, as in the quick start. If Caddy gets no certificate, run `docker compose logs caddy`.

Caddy keeps the address of the page, so the hub's protection against requests from other sites keeps working. The page's live updates work through Caddy too. Caddy also sends HSTS, so browsers only use HTTPS for this domain.

## 9. Security notes

- **The token opens everything.** Whoever has `HUB_TOKEN` can drive agents on all your machines. Treat it like a password: use a long random value, keep `.env` readable by you only, and never commit it (Git ignores `.env`). To change it, edit `.env`, run `docker compose up -d`, then enter the new token in the page.
- **Ports:** the hub, its relay ports ([section 10](#10-vs-code-review-apps-and-the-live-browser)) and the demo are published on `127.0.0.1` only. Docker publishes ports past host firewalls such as ufw or firewalld. With HTTPS, Caddy's 80 and 443 are the only public ports.
- **The container:**
  - it runs as a user without rights (uid 1000), on a read-only filesystem;
  - it has no Linux capabilities, and `no-new-privileges` is on;
  - tini runs as process 1;
  - `/tmp` is a small temporary filesystem from which nothing can be executed.
- **The image holds no secret.** The build context is an allowlist (`.dockerignore`): `.env`, `hub.yml` and local data never enter it. Secrets live in the volumes only, so protect the volumes and your backups.
- **Your ssh-agent:** while it is shared with the container, the hub can use your keys. Share it only while you add machines.
- **An admin password or key given in the page** is kept in memory only, for the setup (at most 30 minutes unused). It never goes on a command line, in the database or in the logs.
- **Never mount the Docker socket** into the hub: it would give root access to the host. This is why Obsidian runs as its own service, which the hub does not control.
- **The demo** has no token: keep its port on `127.0.0.1`.

## 10. VS Code, review apps and the live browser

Three features open on a port of their own, next to the hub's:

- the app of a branch, with « Ouvrir l'application » during a review;
- VS Code in the browser;
- the live test browser.

Each one gets its own address (its own port), never the hub's. The app written by the agents, or a VS Code extension, can therefore never read the hub's token. In a container, the hub takes these ports from `HUB_RELAY_PORTS` (default `8800-8819`, 200 ports at most), and Compose publishes them like the hub's port, on `127.0.0.1`. The links take the address you use for the hub: from http://127.0.0.1:8790 you get http://127.0.0.1:8801, from http://10.0.0.5:8790 you get http://10.0.0.5:8801.

- **The same numbers inside and outside.** The hub builds the links from the port it listens on, so publish `8800-8819` as `8800-8819`. To change it, set `HUB_RELAY_PORTS` in `.env`, then run `docker compose up -d`.
- **If you reach the hub from another computer** on your local network, publish these ports the same way as the hub's port. For example, set `HUB_RELAY_BIND=0.0.0.0` in `.env` (trusted network only), then run `docker compose up -d`. Open the ports in the server's firewall if it has one.
- **Hub deployed by a platform (Dokploy, Portainer…) with its own copy of the compose file:** add the same two things to that copy, under the `hub` service: `HUB_RELAY_PORTS: "8800-8819"` in `environment`, and `- "8800-8819:8800-8819"` in `ports` (with the same address as the hub's port). Then redeploy.
- **Each one has its own lock.** The app of a review needs the link from the review (a secret, then a cookie): without it, the page says to open it from the hub. VS Code checks its own token, and the live browser a per-browser token.
- **Plain http on another computer:** Chrome only treats `https://`, `127.0.0.1` and `localhost` as secure addresses. VS Code's panels, including the Claude chat, need one. The VS Code page of the hub then gives you the address to add in `chrome://flags/#unsafely-treat-insecure-origin-as-secure` (one per machine).
- **Behind HTTPS (Caddy, [section 8](#8-remote-access-over-https))** these three stay in plain http on their own ports: they do not work through Caddy yet.
- **Review apps straight from the Docker VM (optional, per VM).** In Infrastructure, « Modifier » on the Docker VM, check « Publier les applications des relectures sur l'adresse de cette machine ». « Ouvrir l'application » then goes straight to `http://<VM address>:<port>`: a small relay container next to the app, published on a port Docker picks (usually 32768 to 60999), removed with the app when you decide. It is faster than the hub's relay and websockets work. The other side: during the review, any computer that reaches the VM opens the app without a token, and the page's errors are not recorded for the review. The hub checks the link before showing it; if the VM cannot publish it (scripts from before this setting, firewall), the link goes through the hub and the review says why. After an update, rerun « Scripts du moteur sur la machine » on the VM.

Obsidian works in a container through the hub's own port: it is the `obsidian` service (see [5](#5-day-to-day)).

The image has no browser (`playwright-core` is a development dependency). Only the demo uses it, to take real screenshots. Without it, the demo shows drawn screenshots instead.

## 11. Troubleshooting

| You see | What to do |
|---|---|
| `required variable HUB_TOKEN is missing a value` | You have no `.env`, or `HUB_TOKEN` is empty in it. Set it as in the [quick start](#3-quick-start-the-hub). The demo needs no token: `docker compose -f compose.demo.yaml up`. |
| `pull access denied for sys-hub`, then `Building` | Harmless. No image is published yet, so Compose first looked for it on Docker Hub, then built it on your computer. `docker compose up -d --build` builds it directly. |
| `port is already allocated` or `address already in use` | Another program uses the port. Set `HUB_PORT_PUBLISHED=8791` in `.env`, then run `docker compose up -d`. For the demo, see [section 2](#2-try-the-demo-one-command-no-account). |
| The log says `http://0.0.0.0:8790` | That address is inside the container. Open http://127.0.0.1:8790. |
| The page keeps asking « Jeton requis » | The token differs from `.env`. Copy it again, without spaces or quotes. After you edit `.env`, run `docker compose up -d`, not `restart`. |
| `unhealthy`, or the container restarts | Run `docker compose logs --tail=50 hub`. |
| `Permission denied` in `/data`, `/brains` or `/home/node`, or git says `dubious ownership` | Files in the volumes must belong to uid 1000. If you mounted a host folder instead of a volume, run `sudo chown -R 1000:1000 <folder>`. For a volume, run `docker compose run --rm --no-deps --user 0 --cap-add CHOWN --cap-add DAC_READ_SEARCH --entrypoint chown hub -R 1000:1000 /data /brains /home/node`. |
| `Host key verification failed`, or a machine's fingerprint changed | Ask whoever runs the machine whether it was reinstalled. If so, remove the old key with `docker compose exec hub ssh-keygen -R web-1.example.com -f /data/known_hosts` (`-R '[web-1.example.com]:2222'` for another port). Then confirm the new fingerprint in the wizard. |
| `ssh-add -l` in the container: "Could not open a connection" | The agent is not shared. Check `compose.override.yaml` and run `docker compose up -d` from a shell where `SSH_AUTH_SOCK` is set. |
| `ssh-add -l` in the container: "Permission denied" | Linux: give uid 1000 access to the socket, with `setfacl` as shown in [4.2](#42-add-your-machines-the-setup-wizard). |
| `git push` of the Brains fails | The hub's deploy key needs **write** access on the Brains repository (see [4.1](#41-your-brains-repository)). |
| « Ouvrir l'application », VS Code or the live browser do not open | Their ports (`8800-8819`) must be reachable from your browser, like the hub's port: see [section 10](#10-vs-code-review-apps-and-the-live-browser). « plus de port libre dans la plage »: close a VS Code, a review or a live browser, or widen `HUB_RELAY_PORTS`. |
