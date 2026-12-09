#!/usr/bin/env bash
# Lance le hub du lab depuis le dossier du projet, comme en vrai (npm start), avec un ssh-agent dédié
# qui ne contient QUE la clé admin du lab (en vrai: ta clé admin dans ton ssh-agent, jamais stockée par le hub).
set -euo pipefail
LAB="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(dirname "$LAB")"
need="22.18"
ok() { node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)" 2>/dev/null; }
if ! ok; then
  for d in /opt/homebrew/opt/node/bin /opt/homebrew/opt/node@22/bin /usr/local/opt/node/bin; do
    if [[ -x "$d/node" ]] && "$d/node" --version >/dev/null 2>&1; then export PATH="$d:$PATH"; ok && break; fi
  done
  ok || { echo "Node >= $need introuvable (node par défaut: $(node --version 2>/dev/null))" >&2; exit 1; }
  echo "node par défaut trop ancien: utilise $(command -v node) ($(node --version))"
fi
eval "$(ssh-agent -s)" >/dev/null
trap 'ssh-agent -k >/dev/null 2>&1 || true' EXIT
ssh-add -q "$LAB/.state/keys/admin"
cd "$ROOT"
npm start -- --config lab/hub.yml
