#!/usr/bin/env bash
set -euo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"
name="$1"; slug="$2"; owner="${slug%%/*}"
grep -qxF -- "$owner" "$HUB/owners.allow" || { echo '{"error":"proprietaire non autorise"}'; exit 65; }
[[ -d "$WORK/$name" ]] && { echo '{"state":"exists"}'; exit 0; }
gh=""; [[ -x "$HUB/gh/bin/gh" ]] && gh="$HUB/gh/bin/gh"; [[ -n "$gh" ]] || gh=$(command -v gh 2>/dev/null || true)
if [[ -z "${GIT_CLONE_PREFIX:-}" && -n "$gh" ]] && GH_PROMPT_DISABLED=1 "$gh" auth status --hostname github.com >/dev/null 2>&1 \
   && GH_PROMPT_DISABLED=1 "$gh" repo view "$slug" --json name >/dev/null 2>&1; then
  git clone "https://github.com/$slug.git" "$WORK/$name"         # compte GitHub connecté depuis le hub (gh auth setup-git)
else
  git clone "${GIT_CLONE_PREFIX:-git@github.com:}$slug.git" "$WORK/$name"
fi
echo '{"state":"cloned"}'
