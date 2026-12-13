#!/usr/bin/env bash
# Fusion des branches d'une équipe (une par agent dev) dans la branche du workflow, lancée par le hub quand toutes les
# tâches sont faites. Branches: fichier $HUB_ARGS (une par ligne, validées par run.sh). Une branche en conflit est
# laissée de côté (merge annulé) et signalée: verdict « fail » avec les fichiers en conflit, pour que la suite du
# workflow (souvent le manager) les règle. Rien n'est poussé ici: le hub pousse si le verdict est « pass ».
set -uo pipefail
mkdir -p .hub
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-$(git config user.name || echo sys-hub)}" GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-$(git config user.email || echo sys-hub@localhost)}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
git fetch -q origin --prune 2>/dev/null || true
merged=(); conflicts=()
while IFS= read -r b; do
  [[ -z "$b" ]] && continue
  if ! git rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null; then conflicts+=("$b|branche absente sur le dépôt"); continue; fi
  if git merge --no-ff --no-edit -m "Fusion de la branche $b (équipe)" "origin/$b" >>.hub/merge.log 2>&1; then
    merged+=("$b")
  else
    files=$(git diff --name-only --diff-filter=U 2>/dev/null | head -20 | paste -sd, - || true)
    git merge --abort >/dev/null 2>&1 || git reset -q --hard HEAD
    conflicts+=("$b|conflit sur ${files:-fichiers inconnus}")
  fi
done <"${HUB_ARGS:-/dev/null}"
m=$(printf '%s\n' "${merged[@]+"${merged[@]}"}" | jq -R -s -c 'split("\n")|map(select(length>0))')
c=$(printf '%s\n' "${conflicts[@]+"${conflicts[@]}"}" | jq -R -s -c 'split("\n")|map(select(length>0))|map(split("|")|{branch:.[0],detail:.[1]})')
if [[ "$(jq length <<<"$c")" -eq 0 ]]; then v=pass; else v=fail; fi
jq -nc --arg v "$v" --argjson m "$m" --argjson c "$c" '{verdict:$v, merged:$m, conflicts:$c}' >.hub/verdict.json
msg="fusion : $(jq length <<<"$m") branche(s) fusionnée(s)"
[[ "$v" == fail ]] && msg+=", $(jq length <<<"$c") non fusionnée(s) : $(jq -r 'map(.branch + " (" + .detail + ")")|join(" ; ")' <<<"$c")"
jq -nc --arg r "$msg" '{type:"result",subtype:"success",result:$r}'
exit 0
