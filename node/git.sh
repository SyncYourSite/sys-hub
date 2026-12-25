#!/usr/bin/env bash
# Git d'un projet, vu depuis le clone principal de ce serveur ($WORK/<dépôt>), pour l'arbre Git du hub:
#   graph    <dépôt>            branches (locales et origin) et derniers commits, après un fetch; ce qui est sur origin ou pas
#   branches <dépôt>            les branches d'origin (après un fetch) et la branche par défaut du dépôt (#default)
#   diff     <dépôt> <branche>  fichiers changés et patch de la branche par rapport à la branche de base
#   branch   <dépôt> <branche>  crée la branche depuis la branche de base et la pousse (nouvelle fonctionnalité d'une tâche)
#   push     <dépôt> <branche>  pousse la branche (jamais la base, main ni master: ça passe par une pull request ou
#                               « ship »); dit si quelque chose est parti d'ici (« changed »), jamais de push forcé
#   pr       <dépôt> <branche>  ouvre une pull request vers la branche de base avec gh (titre et texte en JSON sur stdin)
#   drop-check <dépôt>          tâche supprimée: ce que la suppression de ses branches emporterait (une branche par ligne sur
#                               stdin; lecture seule). Une ligne JSON par branche
#   drop     <dépôt>            les supprime: sur origin (si elle n'a pas bougé), ses espaces de travail d'agents, puis la copie
#                               d'ici. Jamais une branche de base, ni une branche qui sert à une pull request ouverte
# Dernier argument, facultatif: la branche de base (réglages du projet ou de la tâche). Sans lui: la branche par défaut du
# dépôt (origin/HEAD, posé par git clone), sinon main, sinon master.
# Les arguments sont vérifiés par entry.sh puis encore ici. Aucune commande libre: seulement celles-là.
set -Eeuo pipefail
WORK="${WORK_HOME:-$HOME/work}"
cmd="${1:-}"; repo="${2:-}"; br="${3:-}"; want="${4:-}"
bad() { echo "arguments invalides" >&2; exit 64; }
[[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || bad
d="$WORK/$repo"
[[ -d "$d/.git" || -f "$d/.git" ]] || { echo "dépôt $repo absent de ce serveur" >&2; exit 3; }
# pas de « origin/… », « refs/… », « remotes/… » ni de HEAD: une branche locale origin/main masquerait la vraie
okbr() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$ && "$1" != *..* && "$1" != *//* && "$1" != */ && "$1" != *.lock && "$1" != *@\{* \
  && ! "$1" =~ ^(origin|refs|remotes)/ && "/$1/" != */HEAD/* ]]; }
[[ -z "$want" ]] || okbr "$want" || bad
G() { git -C "$d" "$@"; }
to() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }   # macOS sans coreutils: pas de timeout
# la branche par défaut du dépôt sur origin, en nom complet (rien ne peut la masquer): origin/HEAD, posé par git clone (relu
# sur origin s'il manque), sinon main, sinon master; HEAD si aucune
default_ref() {
  local r b
  r=$(G symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null || true)
  if [[ -z "$r" ]]; then to 15 git -C "$d" remote set-head origin --auto >/dev/null 2>&1 || true; r=$(G symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null || true); fi
  if [[ "$r" == refs/remotes/origin/* && "$r" != refs/remotes/origin/HEAD ]] && G rev-parse -q --verify "$r" >/dev/null; then echo "$r"; return; fi
  for b in main master; do G rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null && { echo "refs/remotes/origin/$b"; return; }; done
  echo HEAD
}
# la branche de base: celle demandée ($want, si origin l'a), sinon la branche par défaut
base_ref() { if [[ -n "$want" ]] && G rev-parse -q --verify "refs/remotes/origin/$want" >/dev/null; then echo "refs/remotes/origin/$want"; else default_ref; fi; }
# une branche de base demandée doit exister: jamais une pull request ou une branche partie d'ailleurs en silence
need_base() { [[ -z "$want" ]] || G rev-parse -q --verify "refs/remotes/origin/$want" >/dev/null \
  || { echo "branche de base $want absente d'origin pour $repo : choisis-en une autre (Réglages du projet ou la tâche)" >&2; exit 3; }; }
# la copie la plus avancée de la branche: origin quand la locale est en retard (travail poussé depuis un autre serveur)
ref_of() {
  local l="refs/heads/$1" r="refs/remotes/origin/$1" hl hr
  hl=$(G rev-parse -q --verify "$l" 2>/dev/null || true); hr=$(G rev-parse -q --verify "$r" 2>/dev/null || true)
  if [[ -n "$hl" && -n "$hr" ]]; then
    if [[ "$hl" != "$hr" ]] && G merge-base --is-ancestor "$hl" "$hr" 2>/dev/null; then echo "$r"; else echo "$l"; fi
  elif [[ -n "$hl" ]]; then echo "$l"
  elif [[ -n "$hr" ]]; then echo "$r"
  else return 1; fi
}
# avance / retard d'une branche locale sur SA copie d'origin (même nom), qu'un suivi soit réglé ou non: une branche d'agent
# suit origin/main (worktree créé depuis main), son « upstream:track » compterait main. Absente d'origin: ses commits qui
# ne sont sur aucune branche d'origin (pas encore poussés). Écrit comme %(upstream:track): un hub plus ancien le lit tel quel.
# $rr: les branches d'origin, une par ligne, lues une seule fois (pas un appel à git par branche pour le savoir)
track_of() {
  local a b n
  if [[ "$rr" == *$'\n'"refs/remotes/origin/$1"$'\n'* ]]; then
    n=$(G rev-list --left-right --count "refs/heads/$1...refs/remotes/origin/$1" 2>/dev/null) || return 0
    a=${n%%[!0-9]*}; b=${n##*[!0-9]}
  else
    a=$(G rev-list --count "refs/heads/$1" --not --remotes=origin -- 2>/dev/null) || return 0; b=0
  fi
  [[ "$a" =~ ^[0-9]+$ && "$b" =~ ^[0-9]+$ ]] || return 0
  if (( a > 0 && b > 0 )); then echo "[ahead $a, behind $b]"; elif (( a > 0 )); then echo "[ahead $a]"; elif (( b > 0 )); then echo "[behind $b]"; fi
  return 0
}

case "$cmd" in
  graph)
    [[ -z "$br" ]] || bad
    # « #fetched »: branches d'origin relues à l'instant (avec plusieurs serveurs, le hub les prend chez un serveur à jour).
    # Pas l'heure de FETCH_HEAD: un fetch qui échoue le vide et le date quand même.
    if to 25 git -C "$d" fetch -q --prune origin 2>/dev/null; then echo "#fetched $(date +%s)"
    else echo "#warn fetch impossible: branches distantes peut-être pas à jour"; fi
    [[ -z "$want" ]] || G rev-parse -q --verify "refs/remotes/origin/$want" >/dev/null || echo "#warn branche de base $want absente d'origin : la branche par défaut est montrée à la place"
    b=$(base_ref); echo "#base ${b#refs/remotes/}"
    df=$(default_ref); [[ "$df" == HEAD ]] || echo "#default ${df#refs/remotes/}"
    echo "#branches"
    # séparateur \x1f, pas une tabulation: read garde les champs vides (pas de suivi) et les tabulations du sujet
    f='%(refname)%1f%(objectname)%1f%(committerdate:unix)%1f%(upstream:track)%1f%(contents:subject)'
    rr=$'\n'"$(G for-each-ref --format='%(refname)' refs/remotes/origin 2>/dev/null || true)"$'\n'
    # les 60 branches les plus récentes PAR NOM (locale ou sur origin), chacune avec ses deux copies: 60 références
    # feraient sortir la copie d'origin d'une vieille branche quand sa locale reste (plus récente), et le hub la dirait
    # « pas encore poussée » alors qu'elle est sur origin. Un nom de branche n'a ni espace, ni « * », ni « ? », ni « [ »:
    # motifs exacts. Rien que bash et git (une machine sans sed ni awk dans le PATH du hub lit pareil)
    ps=(); k=0; sn=' '
    while IFS= read -r n; do
      n=${n#refs/heads/}; n=${n#refs/remotes/origin/}
      [[ "$n" == HEAD || "$sn" == *" $n "* ]] && continue
      sn+="$n "; ps+=("refs/heads/$n" "refs/remotes/origin/$n"); (( ++k < 60 )) || break
    done < <(G for-each-ref --sort=-committerdate --format='%(refname)' refs/heads refs/remotes/origin 2>/dev/null || true)
    seen=' '
    # la base toujours (les 60 branches les plus récentes peuvent toutes l'être plus que main), puis les plus récentes;
    # chaque branche une fois, avec pour une locale son avance / retard sur sa copie d'origin (track_of)
    { [[ "$b" == HEAD ]] || G for-each-ref --format="$f" "refs/heads/${b#refs/remotes/origin/}" "$b" refs/remotes/origin/HEAD
      [[ ${#ps[@]} -eq 0 ]] || G for-each-ref --sort=-committerdate --format="$f" "${ps[@]}"; } |
    while IFS=$'\x1f' read -r ref sha at track subj; do
      [[ "$seen" != *" $ref "* ]] || continue; seen+="$ref "
      [[ "$ref" != refs/heads/* ]] || track=$(track_of "${ref#refs/heads/}")
      printf '%s\t%s\t%s\t%s\t%s\n' "$ref" "$sha" "$at" "$track" "$subj"
    done
    echo "#commits"
    lg=$(G log --topo-order -n 160 --format='%H%x09%P%x09%an%x09%at%x09%s' --branches --remotes=origin -- 2>/dev/null || true)
    [[ -z "$lg" ]] || printf '%s\n' "$lg"
    # les commits de l'arbre où pointe une branche d'origin, TOUTES (l'en-tête n'en liste que 60): le hub y lit exactement
    # ce qui est sur origin (en ordre topologique, une branche qui atteint un commit lu est lue avant lui), sans dépendre
    # de « #unpushed » (coupé à 500, faux quand les dates des commits ne suivent pas l'histoire). 160 lignes au plus.
    # Avant « #unpushed »: un hub plus ancien lit ces lignes d'une colonne comme des commits illisibles et les ignore.
    echo "#origin"
    ws=' '; while IFS= read -r l; do [[ -z "$l" ]] || ws+="${l%%$'\t'*} "; done <<<"$lg"
    so=' '
    while IFS= read -r s; do
      [[ -n "$s" && "$ws" == *" $s "* && "$so" != *" $s "* ]] || continue
      so+="$s "; echo "$s"
    done < <(G for-each-ref --format='%(objectname)' refs/remotes/origin 2>/dev/null || true)
    # les commits des branches locales qui ne sont sur aucune branche d'origin: pas encore poussés (500 au plus). Après
    # les commits: un hub plus ancien ignore cette section (une seule colonne par ligne)
    echo "#unpushed"
    G rev-list --max-count=500 --branches --not --remotes=origin -- 2>/dev/null || true
    ;;
  branches)
    [[ -z "$br" ]] || bad
    to 25 git -C "$d" fetch -q --prune origin 2>/dev/null || echo "#warn fetch impossible: branches distantes peut-être pas à jour"
    df=$(default_ref); [[ "$df" == HEAD ]] || echo "#default ${df#refs/remotes/origin/}"
    G for-each-ref --sort=-committerdate --count=1000 --format='%(refname)' refs/remotes/origin 2>/dev/null \
      | while IFS= read -r r; do r=${r#refs/remotes/origin/}; [[ "$r" == HEAD ]] || echo "$r"; done
    ;;
  diff)
    okbr "$br" || bad
    # la dernière version poussée de la branche, et la base à jour: avec un vieux origin/main, une branche où main a été
    # fusionné montrerait les changements de main comme les siens. Branche absente d'origin: la base seule.
    b=$(base_ref); bs=()
    [[ "$b" == HEAD || "$b" == "refs/remotes/origin/$br" ]] || bs=("+refs/heads/${b#refs/remotes/origin/}:$b")
    to 20 git -C "$d" fetch -q origin "+refs/heads/$br:refs/remotes/origin/$br" ${bs[@]+"${bs[@]}"} 2>/dev/null \
      || { [[ ${#bs[@]} -eq 0 ]] || to 20 git -C "$d" fetch -q origin "${bs[@]}" 2>/dev/null; } || true
    ref=$(ref_of "$br") || { echo "branche inconnue : $br" >&2; exit 3; }
    base=$(G merge-base "$b" "$ref" 2>/dev/null || echo "$b")
    # le patch d'abord, dans un fichier: plus de 600 000 octets lus = coupé, et « #cut 1 » le dit au hub sans ambiguïté
    # (des caractères décodés comptés là-bas se tromperaient sur un patch qui n'est pas en UTF-8)
    p=$(mktemp); trap 'rm -f "$p"' EXIT
    # « head » coupe la sortie: git reçoit SIGPIPE (141), qui n'est pas une erreur ici. 401 lignes: le hub voit la coupe.
    { G diff --no-color --no-ext-diff -U3 "$base" "$ref" | head -c 600001 >"$p"; } || true
    echo "#range $(G rev-parse --short "$base")..$(G rev-parse --short "$ref")"
    if [[ $(wc -c <"$p") -gt 600000 ]]; then echo "#cut 1"; else echo "#cut 0"; fi
    echo "#files"
    { G diff --numstat "$base" "$ref" | head -n 401; } || true
    echo "#patch"
    head -c 600000 "$p"
    ;;
  branch)
    okbr "$br" || bad
    [[ "$br" =~ ^(main|master|HEAD)$ ]] && { echo "nom de branche réservé" >&2; exit 64; }
    G rev-parse -q --verify "refs/heads/$br" >/dev/null && { echo "la branche $br existe déjà" >&2; exit 3; }
    taken() { echo "la branche $br existe déjà sur le dépôt distant : choisis un autre nom" >&2; exit 3; }
    G rev-parse -q --verify "refs/remotes/origin/$br" >/dev/null && taken
    need_base; b=$(base_ref); [[ "$b" != HEAD ]] || { echo "branche par défaut de $repo introuvable sur origin" >&2; exit 3; }
    [[ "refs/remotes/origin/$br" != "$b" ]] || { echo "c'est la branche de base : choisis un autre nom" >&2; exit 64; }
    G branch --no-track "$br" "$b"
    # push refusé: la branche qu'on vient de créer est retirée, sinon chaque nouvel essai répondrait « existe déjà ».
    # Le nom déjà pris sur le dépôt distant (poussé d'ailleurs) se dit tel quel: réessayer n'y changerait rien.
    G push -q -u origin "refs/heads/$br:refs/heads/$br" 2>&1 | tail -n 3 \
      || { G branch -q -D "$br" >/dev/null 2>&1 || true
           to 15 git -C "$d" ls-remote --exit-code --heads origin "refs/heads/$br" >/dev/null 2>&1 && taken
           echo "push impossible : branche pas créée, réessaie plus tard" >&2; exit 5; }
    echo "{\"branch\":\"$br\",\"pushed\":true}"
    ;;
  push)
    okbr "$br" || bad
    [[ "$br" =~ ^(main|master)$ || "refs/remotes/origin/$br" == "$(base_ref)" ]] && { echo "pas de push direct sur $br : passe par une pull request" >&2; exit 64; }
    G rev-parse -q --verify "refs/heads/$br" >/dev/null || { echo "branche $br absente de ce serveur (rien à pousser d'ici)" >&2; exit 3; }
    # jamais poussée et aucun commit à elle (le dépôt lié d'un projet que la tâche n'a pas touché, une session qui n'a rien
    # commité): pas de branche vide sur origin. Le hub essaie la copie d'un autre serveur.
    if ! G rev-parse -q --verify "refs/remotes/origin/$br" >/dev/null; then
      b=$(base_ref)
      if [[ "$b" != HEAD ]] && [[ "$(G rev-list --count "$b..refs/heads/$br" 2>/dev/null || echo 1)" == 0 ]]; then
        echo "branche $br sans commit à elle sur ce serveur (rien à pousser d'ici)" >&2; exit 3; fi
    fi
    # --porcelain: une ligne par référence (« = » déjà à jour, « ! » refusée): le hub apprend si quelque chose est parti
    # d'ici (changed: false, rien à pousser: une autre copie de la branche a peut-être le travail), et un refus se dit en
    # français en dernière ligne, pas avec les conseils de git (« hint: … »)
    e=$(mktemp); trap 'rm -f "$e"' EXIT
    if o=$(G push --porcelain -u origin "refs/heads/$br:refs/heads/$br" 2>"$e"); then
      ch=' '; while IFS= read -r l; do [[ "$l" == ?$'\t'refs/heads/* ]] && { ch=${l:0:1}; break; }; done <<<"$o"
      [[ "$ch" == '=' ]] && c=false || c=true
      echo "{\"branch\":\"$br\",\"pushed\":true,\"changed\":$c}"
    else
      why=''; while IFS= read -r l; do [[ "$l" == '!'$'\t'* ]] && { why=${l##*$'\t'}; break; }; done <<<"$o"
      case "$why" in
        *non-fast-forward*|*'fetch first'*|*'stale info'*)
          echo "push refusé : origin a sur $br des commits que la copie de ce serveur n'a pas (en retard ou divergée). Récupère-les d'abord (rebase ou fusion) : le hub ne force jamais un push" >&2; exit 6 ;;
        *'remote rejected'*)
          r=$(sed -n 's/^remote: *//p' "$e" | sed 's/[[:space:]]*$//' | grep -v '^$' | tail -n 1 || true)
          echo "push refusé par origin${r:+ : $r} ${why#*] }" >&2; exit 6 ;;
      esac
      m=$(grep -m1 -E '^(fatal|error): ' "$e" || true)
      echo "push impossible${m:+ : ${m#*: }}" >&2; exit 1
    fi
    ;;
  pr)
    okbr "$br" || bad
    command -v gh >/dev/null || { echo "gh absent : connecte GitHub sur ce serveur (page Connexions)" >&2; exit 3; }
    command -v jq >/dev/null || { echo "jq absent" >&2; exit 3; }
    in=$(head -c 80000)                                   # le hub envoie 16 000 caractères au plus (jusqu'à 4 octets chacun)
    # coupés en caractères (jq), aux limites du hub: jamais un titre valide raccourci, jamais un caractère coupé en deux
    title=$(jq -r '.title // empty | tostring | .[:240]' <<<"$in" || true); body=$(jq -r '.body // empty | tostring | .[:16000]' <<<"$in" || true)
    [[ -n "$title" ]] || { echo "titre requis" >&2; exit 64; }
    need_base; base=$(base_ref); [[ "$base" != HEAD ]] || { echo "branche par défaut de $repo introuvable sur origin" >&2; exit 3; }
    base=${base#refs/remotes/origin/}
    [[ "$br" != "$base" ]] || { echo "$br est la branche de base : rien à proposer" >&2; exit 64; }
    cd "$d" && gh pr create --head "$br" --base "$base" --title "$title" --body "${body:-Ouverte depuis SyS Hub.}" 2>&1 | tail -n 3
    ;;
  drop-check|drop)
    [[ -z "$br" ]] || bad
    command -v jq >/dev/null || { echo "jq absent" >&2; exit 3; }
    brs=()
    while IFS= read -r l || [[ -n "$l" ]]; do
      [[ -n "$l" ]] || continue
      okbr "$l" || bad
      brs+=("$l"); (( ${#brs[@]} <= 60 )) || bad
    done
    (( ${#brs[@]} > 0 )) || bad
    # sans origin à jour, on ne sait ni ce qui est déjà fusionné ni si quelqu'un a poussé depuis: rien n'est supprimé
    to 25 git -C "$d" fetch -q --prune origin 2>/dev/null || { echo "origin de $repo ne répond pas : aucune branche supprimée" >&2; exit 4; }
    b=$(base_ref); df=$(default_ref)
    real() { (cd -P "$1" 2>/dev/null && pwd -P) || true; }
    W=$(real "$WORK"); T=$(real "$WORK/.wt")
    # un espace de travail créé par le hub (voir repo.sh): $WORK/.wt/<session> ou $WORK/.wt/.links/<session>/<dépôt>
    in_wt() {
      local r s; [[ -n "$T" && -d "$1" && ! -L "$1" ]] || return 1; r=$(real "$1")
      [[ "${r%/*}" == "$T" && "${r##*/}" =~ ^[A-Za-z0-9_-]{8,64}$ ]] && return 0
      s=${r%/*}; [[ "${r##*/}" == "$repo" && "${s%/*}" == "$T/.links" && "${s##*/}" =~ ^[A-Za-z0-9_-]{8,64}$ ]]
    }
    holders() {                                            # les dossiers où la branche est ouverte, un par ligne
      local l p=''
      while IFS= read -r l; do
        case "$l" in 'worktree '*) p=${l#worktree } ;; "branch refs/heads/$1") printf '%s\n' "$p" ;; esac
      done < <(G worktree list --porcelain 2>/dev/null || true)
    }
    # pull requests de la branche (absente d'origin: aucune d'ouverte possible). target: une autre pull request la vise
    prs() {
      local o st u oid
      pr=none; url=''
      [[ -n "$hr" ]] || return 0
      if command -v gh >/dev/null 2>&1 \
        && o=$(cd "$d" && to 20 gh pr list --base "$1" --state open --limit 1 --json url --jq '.[].url' 2>/dev/null); then
        if [[ -n "$o" ]]; then pr=target; url=${o%%$'\n'*}; return 0; fi
        if o=$(cd "$d" && to 20 gh pr list --head "$1" --state all --limit 30 --json state,url,headRefOid --jq '.[]|[.state,.url,.headRefOid]|join(" ")' 2>/dev/null); then
          while read -r st u oid; do
            case "$st" in
              OPEN) pr=open; url=$u; return 0 ;;
              # fusionnée telle quelle (aussi en un seul commit, « squash »): tout son travail est déjà dans la base
              MERGED) if [[ "$oid" == "$hr" ]] && { [[ -z "$hl" ]] || G merge-base --is-ancestor "$hl" "$hr" 2>/dev/null; }; then pr=merged; url=$u; fi ;;
            esac
          done <<<"$o"
          return 0
        fi
      fi
      # gh absent, pas connecté ou muet: sur GitHub, une pull request ouverte a pu nous échapper
      if [[ "$(G config --get remote.origin.url 2>/dev/null || true) $(G remote get-url origin 2>/dev/null || true)" == *github.com* ]]; then pr=unknown; fi
    }
    # tout sur une branche: copies, travail absent de la base, fichiers pas commités, ce qui empêche de la supprimer (why)
    look() {
      local p c
      hl=$(G rev-parse -q --verify "refs/heads/$1" 2>/dev/null || true); hr=$(G rev-parse -q --verify "refs/remotes/origin/$1" 2>/dev/null || true)
      why=''; n=0; dirty=0; pr=none; url=''; wts=()
      [[ -n "$hl$hr" ]] || return 0
      if [[ "$1" == main || "$1" == master || "refs/remotes/origin/$1" == "$b" || "refs/remotes/origin/$1" == "$df" ]]; then why="c'est une branche de base"; return 0; fi
      n=$(G rev-list --count ${hl:+"$hl"} ${hr:+"$hr"} --not "$b" -- 2>/dev/null || echo 0); [[ "$n" =~ ^[0-9]+$ ]] || n=0
      while IFS= read -r p; do
        [[ -n "$p" && -e "$p" ]] || continue               # dossier déjà parti: « worktree prune » le retire
        if in_wt "$p"; then
          wts+=("$p")
          c=$(GIT_OPTIONAL_LOCKS=0 to 15 git -C "$p" status --porcelain=v1 --untracked-files=normal 2>/dev/null | wc -l | tr -d ' ' || true)
          [[ ! "$c" =~ ^[0-9]+$ ]] || dirty=$((dirty + c))
        elif [[ -n "$W" && "$(real "$p")" == "$W/$repo" ]]; then why="elle est ouverte dans la copie principale du dépôt"
        else why="elle est ouverte dans un autre dossier de la machine"; fi
      done < <(holders "$1")
      prs "$1"
      [[ "$pr" != merged ]] || n=0
      return 0
    }
    for x in "${brs[@]}"; do
      look "$x"; e=false; [[ -z "$hl$hr" ]] || e=true
      if [[ "$cmd" == drop-check ]]; then
        jq -nc --arg b "$x" --argjson e "$e" --arg l "$hl" --arg r "$hr" --argjson n "$n" --argjson f "$dirty" --arg pr "$pr" --arg u "$url" --arg w "$why" \
          '{branch:$b, exists:$e, local:($l != ""), remote:($r != ""), commits:$n, dirty:$f, pr:$pr, url:$u, why:$w}'
        continue
      fi
      case "$pr" in
        open) why="sa pull request est ouverte : $url" ;; target) why="une pull request ouverte la vise : $url" ;;
        unknown) why="impossible de vérifier ses pull requests (GitHub pas connecté sur cette machine ?)" ;;
      esac
      done=false; left=''
      if [[ "$e" == true && -z "$why" ]]; then
        # origin d'abord: refusé (branche protégée, droits, quelqu'un vient de pousser), rien ne part d'ici non plus
        if [[ -n "$hr" ]] && ! o=$(G push -q --force-with-lease="refs/heads/$x:$hr" origin ":refs/heads/$x" 2>&1); then
          why=$(grep -m1 -E 'rejected|^(fatal|error|remote): ' <<<"$o" | sed -E 's#://[^/@ ]*@#://#g' | cut -c1-200 || true); why="origin a refusé : ${why:-push impossible}"
        else
          for p in ${wts[@]+"${wts[@]}"}; do
            G worktree remove --force --force "$p" >/dev/null 2>&1 \
              || { in_wt "$p" && { chmod -R u+w -- "$p" 2>/dev/null || true; rm -rf -- "$p" 2>/dev/null || true; }; } || true
          done
          G worktree prune >/dev/null 2>&1 || true
          done=true
          if [[ -n "$hl" ]] && ! G branch -q -D "$x" >/dev/null 2>&1; then left="sa copie locale est encore utilisée"; fi
        fi
      fi
      jq -nc --arg b "$x" --argjson e "$e" --argjson k "$done" --arg s "${hl:-$hr}" --arg r "$hr" --arg w "$why" --arg l "$left" \
        '{branch:$b, exists:$e, deleted:$k, remote:($k and $r != ""), sha:$s[0:12], why:$w, left:$l}'
    done
    ;;
  *) bad ;;
esac
