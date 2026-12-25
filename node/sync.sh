#!/usr/bin/env bash
# Met à jour Brains (fast-forward seulement) et installe agents/skills/commandes/rôles de Brains dans ~/.claude.
# Additif: les fichiers propres à la machine ne sont jamais supprimés. Seuls les fichiers installés par un sync
# précédent (liste dans ~/.claude/.hub-managed) disparaissent quand ils disparaissent de Brains.
set -euo pipefail
BRAINS="${BRAINS_HOME:-$HOME/brains}"; CLAUDE_DIR="${CLAUDE_HOME_DIR:-$HOME/.claude}"
# Dépôt illisible (réseau, clé retirée): les Brains déjà là sont quand même installés, et le hub en est prévenu (fetch: ko).
fetched=ok
if git -C "$BRAINS" remote get-url origin >/dev/null 2>&1; then git -C "$BRAINS" fetch --quiet origin 2>/dev/null || fetched=ko; fi
if git -C "$BRAINS" rev-parse --verify -q origin/main >/dev/null 2>&1; then
  git -C "$BRAINS" merge --ff-only --quiet origin/main
fi
mkdir -p "$CLAUDE_DIR"
manifest="$CLAUDE_DIR/.hub-managed"; new=$(mktemp)
for d in roles agents skills commands; do
  src="$BRAINS/global/claude/$d"; [[ -d "$src" ]] || continue
  mkdir -p "$CLAUDE_DIR/$d"; cp -R "$src/." "$CLAUDE_DIR/$d/"
  (cd "$src" && find . -type f | sed "s|^\./|$d/|") >>"$new"
done
# grep, pas sort + comm: selon la machine (Ubuntu 26.04), les deux ne trient pas pareil et comm s'arrête sur « not in sorted order »
if [[ -f "$manifest" ]]; then
  { grep -vxF -f "$new" "$manifest" || true; } | while IFS= read -r f; do
    if [[ -n "$f" && "$f" != *..* && "$f" != /* ]]; then rm -f "${CLAUDE_DIR:?}/${f:?}"; fi
  done
fi
mv "$new" "$manifest"
commit=$(git -C "$BRAINS" rev-parse --short HEAD 2>/dev/null || echo none)
ver=$(claude --version 2>/dev/null | head -1 || true)
jq -nc --arg c "$commit" --arg v "${ver:-absent}" --arg f "$fetched" '{brains_commit:$c, claude_version:$v, fetch:$f}'
