#!/usr/bin/env bash
# claude-mode.sh <dev|qa> <stub|real>
#   stub: remplace ~agent/.local/bin/claude par le faux claude du lab (le vrai est gardé en claude.real)
#   real: remet le vrai claude (installé par l'assistant du hub)
set -euo pipefail
LAB="$(cd "$(dirname "$0")" && pwd)"; ROOT="$(dirname "$LAB")"; ST="$LAB/.state"
case "${1:-}" in
  dev) T=(-p 2222 labadmin@127.0.0.1) ;;
  qa)  T=(labadmin@syshub-qa.orb.local) ;;
  *) echo "usage: $0 <dev|qa> <stub|real>" >&2; exit 2 ;;
esac
mode="${2:-}"; [[ "$mode" == stub || "$mode" == real ]] || { echo "mode: stub|real" >&2; exit 2; }
KH="$HOME/.cache/syshub-lab/known_hosts"; mkdir -p "$(dirname "$KH")"   # hors du projet: ssh refuse apostrophe/espaces dans -o
SSH=(ssh -i "$ST/keys/admin" -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile="$KH" -o StrictHostKeyChecking=accept-new)
REMOTE='set -euo pipefail
mode="$1"; H="$(getent passwd agent | cut -d: -f6)"; [ -n "$H" ] || { echo "utilisateur agent absent" >&2; exit 1; }
B="$H/.local/bin"; S="$H/.local/share/lab-stub"
mkdir -p "$B" "$S"
tar -xzf - -C "$S"
chmod 755 "$S/claude-lab" "$S/claude.mjs"
if [ "$mode" = stub ]; then
  if [ -e "$B/claude" ] && [ ! -e "$B/claude.real" ] && [ "$(readlink "$B/claude")" != "$S/claude-lab" ]; then mv "$B/claude" "$B/claude.real"; fi
  ln -sfn "$S/claude-lab" "$B/claude"
else
  if [ -e "$B/claude.real" ] || [ -L "$B/claude.real" ]; then rm -f "$B/claude"; mv "$B/claude.real" "$B/claude"; fi
fi
chown -R agent: "$H/.local"
echo "$(hostname): claude = $(sudo -n -u agent "$B/claude" --version 2>/dev/null | head -1)"'
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
cp "$ROOT/test/stub/claude" "$tmp/claude.mjs"; cp "$LAB/stub/claude-lab" "$tmp/claude-lab"
tar -czf - -C "$tmp" claude.mjs claude-lab | "${SSH[@]}" "${T[@]}" "sudo -n bash -c $(printf %q "$REMOTE") _ $mode"
