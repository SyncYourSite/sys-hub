#!/usr/bin/env bash
# Met à jour Brains (fast-forward seulement) et installe agents/skills/commandes/rôles de Brains dans ~/.claude.
# Additif: les fichiers propres à la machine ne sont jamais supprimés. Seuls les fichiers installés par un sync
# précédent (liste dans ~/.claude/.hub-managed) disparaissent quand ils disparaissent de Brains.
set -euo pipefail
BRAINS="${BRAINS_HOME:-$HOME/brains}"; CLAUDE_DIR="${CLAUDE_HOME_DIR:-$HOME/.claude}"
git -C "$BRAINS" fetch --quiet origin 2>/dev/null || true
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
sort -o "$new" "$new"
if [[ -f "$manifest" ]]; then
  comm -23 <(sort "$manifest") "$new" | while IFS= read -r f; do
    [[ -n "$f" && "$f" != *..* && "$f" != /* ]] && rm -f "${CLAUDE_DIR:?}/${f:?}"
  done
fi
mv "$new" "$manifest"
commit=$(git -C "$BRAINS" rev-parse --short HEAD 2>/dev/null || echo none)
ver=$(claude --version 2>/dev/null | head -1 || true)
jq -nc --arg c "$commit" --arg v "${ver:-absent}" '{brains_commit:$c, claude_version:$v}'
