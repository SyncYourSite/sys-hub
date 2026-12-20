#!/usr/bin/env bash
# git-access.sh <dev|qa|machine>   (machine: une VM OrbStack syshub-<machine>, ex. dev-2 → syshub-dev-2.orb.local)
# Donne à l'utilisateur agent d'une machine un accès Git aux dépôts du projet, comme tu devrais le faire à la main
# aujourd'hui (l'assistant du hub ne crée de clé que pour les Brains, pas pour les dépôts):
#   1. clé ~/.ssh/id_ed25519 de l'agent (créée si absente), ajoutée au faux GitHub (= deploy key en écriture)
#   2. plomberie du LAB uniquement: git@github.com:… est redirigé vers le faux GitHub (url.insteadOf)
set -euo pipefail
LAB="$(cd "$(dirname "$0")" && pwd)"; ST="$LAB/.state"
case "${1:-}" in
  dev) T=(-p 2222 labadmin@127.0.0.1) ;;
  qa)  T=(labadmin@syshub-qa.orb.local) ;;
  [a-z0-9]*) [[ "$1" =~ ^[a-z0-9][a-z0-9-]{0,40}$ ]] || { echo "usage: $0 <dev|qa|machine>" >&2; exit 2; }; T=(labadmin@syshub-$1.orb.local) ;;
  *) echo "usage: $0 <dev|qa|machine>" >&2; exit 2 ;;
esac
KH="$HOME/.cache/syshub-lab/known_hosts"; mkdir -p "$(dirname "$KH")"
SSH=(ssh -i "$ST/keys/admin" -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile="$KH" -o StrictHostKeyChecking=accept-new)
pub=$("${SSH[@]}" "${T[@]}" "sudo -n -u agent bash -c 'cd ~
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N \"\" -C \"git-\$(hostname)\" -f ~/.ssh/id_ed25519
git config --global url.ssh://git@host.orb.internal:2223/srv/git/.insteadOf git@github.com:
cat ~/.ssh/id_ed25519.pub'")
docker exec syshub-git add-key "$pub"
