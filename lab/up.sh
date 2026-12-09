#!/usr/bin/env bash
# Monte tout le lab: clé admin du lab, faux GitHub + machine Docker, dépôts brains/demo, VM OrbStack.
# Idempotent: relancer ne refait que ce qui manque.
set -euo pipefail
LAB="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(dirname "$LAB")"; ST="$LAB/.state"
mkdir -p "$ST/keys"
[[ -f "$ST/keys/admin" ]] || ssh-keygen -q -t ed25519 -N '' -C labadmin -f "$ST/keys/admin"

echo "== conteneurs (gitserver, node-dev)"
docker compose -f "$LAB/docker-compose.yml" up -d --build

echo "== faux GitHub: clé du développeur + dépôts"
docker exec syshub-git add-key "$(cat "$ST/keys/admin.pub")"
docker exec syshub-git new-repo brains >/dev/null
docker exec syshub-git new-repo labowner/demo >/dev/null
# known_hosts des scripts du lab hors du dossier du projet: ssh refuse les chemins avec apostrophe/espaces dans -o
KH="$HOME/.cache/syshub-lab/known_hosts"; mkdir -p "$(dirname "$KH")"
export GIT_SSH_COMMAND="ssh -i \"$ST/keys/admin\" -o IdentitiesOnly=yes -o UserKnownHostsFile=$KH -o StrictHostKeyChecking=accept-new"
G=ssh://git@127.0.0.1:2223/srv/git
GITC=(git -c user.name=lab-dev -c user.email=lab-dev@example.test)
for _ in $(seq 1 20); do git ls-remote "$G/brains.git" >/dev/null 2>&1 && break; sleep 1; done

seed() {  # seed <dépôt> <dossier source préparé>
  if git ls-remote "$G/$1.git" | grep -q refs/heads/main; then echo "   $1: déjà initialisé"; return; fi
  "${GITC[@]}" -C "$2" init -q -b main && "${GITC[@]}" -C "$2" add -A && "${GITC[@]}" -C "$2" commit -qm "init ($1)"
  "${GITC[@]}" -C "$2" push -q "$G/$1.git" main && echo "   $1: initialisé"
}
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/brains"; cp -R "$ROOT/examples/brains/." "$tmp/brains/"
cp "$LAB/pipelines/"*.yml "$tmp/brains/projects/demo/pipelines/"
printf '%s\n' 'version: 1' 'servers:' '  brains:' '    preset: brains' '    default: true' > "$tmp/brains/infra/mcp.yml"
seed brains "$tmp/brains"

mkdir -p "$tmp/demo"; cp -R "$LAB/demo-repo/." "$tmp/demo/"
seed labowner/demo "$tmp/demo"

[[ -d "$ST/hub-brains/.git" ]] || git clone -q "$G/brains.git" "$ST/hub-brains"

echo "== VM OrbStack (machine QA)"
"$LAB/vm/create-qa-vm.sh"
echo "Lab prêt. Lance le hub: lab/hub.sh"
