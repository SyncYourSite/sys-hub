#!/usr/bin/env bash
# Fusion des branches d'une équipe (une par agent dev) dans la branche du workflow, lancée par le hub quand toutes les
# tâches sont faites. Branches: fichier $HUB_ARGS (une par ligne, validées par run.sh). Une branche en conflit est
# laissée de côté (merge annulé) et signalée: verdict « fail » avec les fichiers en conflit, pour que la suite du
# workflow (souvent le manager) les règle. Rien n'est poussé ici: le hub pousse si le verdict est « pass ».
# Dépôts liés du projet ($HUB_LINKS: « dépôt<TAB>chemin » par ligne): les mêmes branches y sont fusionnées; une branche
# absente d'un dépôt lié veut dire que ce dev n'y a rien changé (pas un conflit).
set -uo pipefail
mkdir -p .hub
export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-$(git config user.name || echo sys-hub)}" GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-$(git config user.email || echo sys-hub@localhost)}"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
log="$PWD/.hub/merge.log"
merged=(); conflicts=()
# $1: dossier du dépôt; $2: préfixe des noms (« front: » pour un dépôt lié, rien pour celui du projet); $3: 1 si une
# branche absente est normale (dépôt lié)
merge_in() {
  local d="$1" p="$2" opt="$3" b files
  git -C "$d" fetch -q origin --prune 2>/dev/null || true
  while IFS= read -r b; do
    [[ -z "$b" ]] && continue
    if ! git -C "$d" rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null; then
      [[ "$opt" == 1 ]] || conflicts+=("$p$b|branche absente sur le dépôt"); continue
    fi
    if git -C "$d" merge --no-ff --no-edit -m "Fusion de la branche $b (équipe)" "origin/$b" >>"$log" 2>&1; then
      merged+=("$p$b")
    else
      files=$(git -C "$d" diff --name-only --diff-filter=U 2>/dev/null | head -20 | paste -sd, - || true)
      git -C "$d" merge --abort >/dev/null 2>&1 || git -C "$d" reset -q --hard HEAD
      conflicts+=("$p$b|conflit sur ${files:-fichiers inconnus}")
    fi
  done <"${HUB_ARGS:-/dev/null}"
}
merge_in "$PWD" "" 0
if [[ -n "${HUB_LINKS:-}" && -f "$HUB_LINKS" ]]; then
  while IFS=$'\t' read -r L LW; do
    [[ -n "$L" && -d "$LW" ]] || continue
    git -C "$LW" symbolic-ref -q HEAD >/dev/null || continue     # copie détachée: rien à fusionner
    merge_in "$LW" "$L: " 1
  done <"$HUB_LINKS"
fi
m=$(printf '%s\n' "${merged[@]+"${merged[@]}"}" | jq -R -s -c 'split("\n")|map(select(length>0))')
c=$(printf '%s\n' "${conflicts[@]+"${conflicts[@]}"}" | jq -R -s -c 'split("\n")|map(select(length>0))|map(split("|")|{branch:.[0],detail:.[1]})')
if [[ "$(jq length <<<"$c")" -eq 0 ]]; then v=pass; else v=fail; fi
jq -nc --arg v "$v" --argjson m "$m" --argjson c "$c" '{verdict:$v, merged:$m, conflicts:$c}' >.hub/verdict.json
msg="fusion : $(jq length <<<"$m") branche(s) fusionnée(s)"
[[ "$v" == fail ]] && msg+=", $(jq length <<<"$c") non fusionnée(s) : $(jq -r 'map(.branch + " (" + .detail + ")")|join(" ; ")' <<<"$c")"
jq -nc --arg r "$msg" '{type:"result",subtype:"success",result:$r}'
exit 0
