#!/usr/bin/env bash
# Copie d'un projet sur ce serveur ($WORK/<dépôt>), quand le projet est supprimé dans le hub:
#   check  <dépôt>  ce qui serait perdu, en lecture seule et sans fetch: branches locales dont des commits ne sont sur
#                   aucune branche d'origin, espaces de travail (worktrees) avec des changements pas commités, leur nombre
#   remove <dépôt>  supprime les worktrees du dépôt (seulement ceux de $WORK/.wt/), « worktree prune », puis le clone
#                   $WORK/<dépôt>: seulement un vrai dossier (pas un lien symbolique) placé directement dans $WORK
# Seulement un vrai clone: son .git est un dossier (pas le fichier .git d'un worktree ou d'un sous-module, qui renvoie au
# dépôt d'un AUTRE projet: « worktree list » y donnerait les espaces de travail de cet autre projet) et git le donne comme
# son propre dépôt principal. Sinon le dossier est laissé en place, et la réponse dit pourquoi (kept).
# Jamais de fetch ni de push: le dépôt GitHub n'est pas touché. Rien hors de $WORK/<dépôt> et de ses worktrees.
# Les arguments sont vérifiés par entry.sh puis encore ici.
set -Eeuo pipefail
WORK="${WORK_HOME:-$HOME/work}"
# lecture seule: « git status » ne réécrit pas l'index (pas d'index.lock pendant qu'un agent travaille dans ce worktree)
export GIT_OPTIONAL_LOCKS=0
bad() { echo "arguments invalides" >&2; exit 64; }
[[ $# -eq 2 ]] || bad
cmd="$1"; repo="$2"
[[ "$cmd" == check || "$cmd" == remove ]] || bad
[[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$repo" != *..* ]] || bad
trap 'echo "repo.sh: échec ligne $LINENO" >&2' ERR
to() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }   # macOS sans coreutils: pas de timeout
fail() { jq -nc --arg e "$1" '{error:$e}'; echo "$1" >&2; exit 3; }
real() { (cd -P "$1" 2>/dev/null && pwd -P) || true; }      # chemin réel d'un dossier (liens résolus), vide s'il n'existe pas
W=$(real "$WORK"); T=$(real "$WORK/.wt"); d="$WORK/$repo"
# un vrai dossier (pas un lien) directement dans $WORK
in_work() { [[ -n "$W" && "$W" != / && -d "$d" && ! -L "$d" && "$(real "$d")" == "$W/$repo" ]]; }
# le dépôt principal selon git (première entrée de « worktree list »): la copie elle-même si c'est bien un clone
main_wt() {
  local line
  while IFS= read -r line; do case "$line" in 'worktree '*) printf '%s\n' "${line#worktree }"; return 0 ;; esac; done \
    < <(to 20 git -C "$d" worktree list --porcelain 2>/dev/null || true)
  return 0
}
# pourquoi le dossier $WORK/<dépôt> (dans $WORK) n'est pas une copie du projet à supprimer; rien: c'en est une
kept_why() {
  local m
  if [[ -L "$d/.git" ]]; then echo "$d/.git est un lien symbolique : dossier laissé en place"; return 0; fi
  if [[ -f "$d/.git" ]]; then echo "$d est un espace de travail (worktree) d'un autre dépôt, pas une copie du projet : laissé en place"; return 0; fi
  if [[ ! -d "$d/.git" ]]; then echo "$d n'est pas un dépôt git : dossier laissé en place"; return 0; fi
  m=$(main_wt)
  if [[ -z "$m" || "$(real "$m")" != "$W/$repo" ]]; then echo "$d dépend du dépôt ${m:-inconnu}, pas une copie du projet : laissé en place"; fi
  return 0
}
# un worktree créé par le hub, vrai dossier (pas un lien): $WORK/.wt/<id de session>, ou, pour un dépôt lié à un autre
# projet (front d'un back…), $WORK/.wt/.links/<id de session>/<ce dépôt>
in_wt() {
  local r s; [[ -n "$T" && -d "$1" && ! -L "$1" ]] || return 1; r=$(real "$1")
  [[ "${r%/*}" == "$T" && "${r##*/}" =~ ^[A-Za-z0-9_-]{8,64}$ ]] && return 0
  s=${r%/*}; [[ "${r##*/}" == "$repo" && "${s%/*}" == "$T/.links" && "${s##*/}" =~ ^[A-Za-z0-9_-]{8,64}$ ]]
}
# worktrees du dépôt, le clone lui-même en premier: « chemin<TAB>branche » par ligne (branche vide si détaché)
wt_list() {
  local line p='' b=''
  while IFS= read -r line; do
    case "$line" in
      'worktree '*) p=${line#worktree }; b='' ;;
      'branch refs/heads/'*) b=${line#branch refs/heads/} ;;
      '') [[ -z "$p" ]] || printf '%s\t%s\n' "$p" "$b"; p='' ;;
    esac
  done < <(to 20 git -C "$d" worktree list --porcelain 2>/dev/null || true; echo)
  [[ -z "$p" ]] || printf '%s\t%s\n' "$p" "$b"
}
# fichiers modifiés ou nouveaux (pas commités) d'un worktree; .hub/ est exclu de git (pièces jointes, consignes du hub)
changes() { local n; n=$(to 15 git -C "$1" status --porcelain=v1 --untracked-files=normal 2>/dev/null | wc -l | tr -d ' ') || n=0; [[ "$n" =~ ^[0-9]+$ ]] || n=0; echo "$n"; }
# efface un dossier dont le chemin réel a été vérifié; fichiers en lecture seule (caches de dépendances): droits rendus d'abord
wipe() { rm -rf -- "$1" 2>/dev/null || { chmod -R u+w -- "$1" 2>/dev/null || true; rm -rf -- "$1" 2>/dev/null || true; }; }
# pas une copie du projet: rien à vérifier ni à supprimer, la raison est rendue (le hub la montre)
none() { jq -nc --arg k "${1:-}" '{exists:false, unpushed:[], dirty:[], worktrees:0, others:0} + (if $k == "" then {} else {kept:$k} end)'; exit 0; }
kept() { jq -nc --arg k "$1" '{state:"absent", worktrees:0, kept:$k}'; exit 0; }

case "$cmd" in
  check)
    [[ ! -L "$d" ]] || none "$d est un lien symbolique : pas suivi, laissé en place"
    in_work || none
    k=$(kept_why); [[ -z "$k" ]] || none "$k"
    un='[]'; nun=0; dirty='[]'; wts=0; others=0; first=1
    # branches locales avec des commits sur aucune branche d'origin (pas poussés): perdus avec la copie (50 au plus)
    while IFS= read -r ref; do
      [[ -n "$ref" ]] || continue
      c=$(to 10 git -C "$d" rev-list --count "$ref" --not --remotes=origin -- 2>/dev/null) || continue
      if [[ "$c" =~ ^[0-9]+$ ]] && (( c > 0 )); then
        un=$(jq -c --arg b "${ref#refs/heads/}" --argjson c "$c" '. + [{branch:$b, ahead:$c}]' <<<"$un"); nun=$((nun + 1))
        if (( nun >= 50 )); then break; fi
      fi
    done < <(to 10 git -C "$d" for-each-ref --format='%(refname)' refs/heads/ 2>/dev/null || true)
    while IFS=$'\t' read -r p b; do
      if (( first )); then first=0; p="$d"; name="$repo"
      else
        # worktree périmé (dossier déjà effacé, pas encore « prune »): rien n'y serait perdu, rien ne reste en place
        [[ -e "$p" || -L "$p" ]] || continue
        wts=$((wts + 1)); in_wt "$p" || others=$((others + 1))
        [[ -d "$p" ]] || continue
        name=${p##*/}
      fi
      n=$(changes "$p")
      if (( n > 0 )); then dirty=$(jq -c --arg w "$name" --arg b "$b" --argjson n "$n" '. + [{name:$w, branch:$b, files:$n}]' <<<"$dirty"); fi
    done < <(wt_list)
    jq -nc --argjson un "$un" --argjson dirty "$dirty" --argjson w "$wts" --argjson o "$others" \
      '{exists:true, unpushed:$un, dirty:$dirty, worktrees:$w, others:$o}' ;;
  remove)
    [[ -n "$W" && "$W" != / ]] || { jq -nc '{state:"absent", worktrees:0}'; exit 0; }   # pas de dossier de travail: rien à faire
    [[ -e "$d" || -L "$d" ]] || { jq -nc '{state:"absent", worktrees:0}'; exit 0; }
    [[ ! -L "$d" ]] || kept "$d est un lien symbolique : pas suivi, laissé en place"
    [[ -d "$d" && "$(real "$d")" == "$W/$repo" ]] || fail "$WORK/$repo n'est pas un dossier de $WORK: pas supprimé"
    # pas un clone (sans .git, worktree ou sous-module d'un autre dépôt…): laissé en place, jamais ses worktrees
    k=$(kept_why); [[ -z "$k" ]] || kept "$k"
    n=0; skipped=0; left=''; first=1
    while IFS=$'\t' read -r p b; do
      # la première entrée est le dépôt principal: la copie elle-même (vérifié), sinon rien n'est touché
      if (( first )); then first=0; [[ "$(real "$p")" == "$W/$repo" ]] || fail "dépôt principal inattendu ($p) : rien supprimé"; continue; fi
      [[ -e "$p" || -L "$p" ]] || continue                         # périmé (dossier déjà parti): « worktree prune » le retire
      if in_wt "$p"; then
        r=$(real "$p")
        to 120 git -C "$d" worktree remove --force --force "$r" >/dev/null 2>&1 || wipe "$r"
        if [[ -e "$r" ]]; then left="$r"; else n=$((n + 1)); fi
      elif [[ -e "$p" ]]; then skipped=$((skipped + 1)); fi        # ailleurs que dans $WORK/.wt: jamais touché
    done < <(wt_list)
    # un worktree resté (droits): la copie est gardée, sinon il ne serait plus rattaché à rien
    [[ -z "$left" ]] || fail "espace de travail $left pas supprimé (droits ?): copie gardée"
    to 30 git -C "$d" worktree prune >/dev/null 2>&1 || true
    # dossiers de sessions des dépôts liés restés vides ($WORK/.wt/.links/<id>): seulement les vides
    if [[ -n "$T" && -d "$T/.links" && ! -L "$T/.links" ]]; then find "$T/.links" -mindepth 1 -maxdepth 1 -type d -empty -delete 2>/dev/null || true; fi
    # dernière vérification juste avant d'effacer: vrai dossier, enfant direct de $WORK
    [[ ! -L "$d" && "$(real "$d")" == "$W/$repo" ]] || fail "$WORK/$repo a changé pendant la suppression: pas supprimé"
    wipe "$W/$repo"
    [[ ! -e "$W/$repo" ]] || fail "copie $WORK/$repo pas entièrement supprimée (droits ?)"
    jq -nc --argjson n "$n" --argjson s "$skipped" '{state:"removed", worktrees:$n, skipped:$s}' ;;
esac
