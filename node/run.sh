#!/usr/bin/env bash
# Exécute et suit un run sur ce nœud. Appelé uniquement par entry.sh.
set -Eeuo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
cmd="$1"; id="$2"; arg="${3:-}"; RUN="$HUB/runs/$id"

wt() { cat "$RUN/wt" 2>/dev/null || true; }
# images jointes déposées par « attach » pour ce run (hors de son dossier: start efface un dossier de run sans pid)
STAGE="$HUB/attach/$id"
# réglages d'une session du mode debug (simulateurs, variables, parfois des clés de test), déposés par « debug-env »
DEBUGF="$HUB/debug/$id.json"
start_fail() { rm -rf "$RUN" "$STAGE"; rm -f "$DEBUGF"; echo "{\"error\":\"$1\"}"; exit 65; }

# Identité Git des commits (ceux des agents, et le bouton « Commit » du hub): celle de l'utilisateur agent, réglée à la
# connexion GitHub de la machine. Absente: le compte GitHub connecté la donne (github.sh ident, réglée une fois pour
# toutes), sinon repli « sys-hub » comme merge.sh. Jamais « Author identity unknown », et rien d'écrasé.
git_ident() {
  local d="$1" n e
  n=$(git -C "$d" config user.name 2>/dev/null || true); e=$(git -C "$d" config user.email 2>/dev/null || true)
  if [[ -z "$n" || -z "$e" ]] && [[ -z "${GIT_AUTHOR_EMAIL:-}" && -f "$HUB/bin/github.sh" ]]; then
    if command -v timeout >/dev/null 2>&1; then timeout 20 bash "$HUB/bin/github.sh" ident >/dev/null 2>&1 </dev/null || true
    else bash "$HUB/bin/github.sh" ident >/dev/null 2>&1 </dev/null || true; fi
    n=$(git -C "$d" config user.name 2>/dev/null || true); e=$(git -C "$d" config user.email 2>/dev/null || true)
  fi
  if [[ -n "$n" && -n "$e" ]]; then return 0; fi
  export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-${n:-sys-hub}}" GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-${e:-sys-hub@localhost}}"
  export GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-$GIT_AUTHOR_NAME}" GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-$GIT_AUTHOR_EMAIL}"
}

# Le travail d'un agent à la fin de sa session, ses dépôts liés compris: ses commits pas encore poussés, et les fichiers
# changés qu'il n'a pas enregistrés. Le hub sait ainsi si une commande refusée l'a empêché de finir. Rien pour un script ou
# une copie détachée (testeur), ni si git ne répond pas.
work() {
  local d n c=0 m=0
  [[ "$(jq -r '"\(.kind // "agent") \(.detach // false)"' "$RUN/task.json" 2>/dev/null)" == "agent false" ]] || return 0
  while IFS= read -r d; do
    [[ -n "$d" && -d "$d" ]] || continue
    n=$(git -C "$d" rev-list --count HEAD --not --remotes=origin -- 2>/dev/null) || return 0
    c=$((c + n))
    n=$(git -C "$d" status --porcelain 2>/dev/null | wc -l) || return 0
    m=$((m + n))
  done < <(wt; cut -f2 "$RUN/links" 2>/dev/null || true)
  printf ',"work":{"commits":%d,"dirty":%d}' "$c" "$m"
}

status() {
  [[ -d "$RUN" ]] || { echo '{"state":"unknown"}'; return; }
  # seule la marque d'une annulation arrivée avant le start: rien n'a jamais tourné ici
  if [[ -f "$RUN/cancel" && ! -f "$RUN/task.json" && ! -f "$RUN/pid" && ! -f "$RUN/exit_code" ]]; then echo '{"state":"unknown"}'; return; fi
  bytes=0; [[ -f "$RUN/stream.jsonl" ]] && bytes=$(wc -c <"$RUN/stream.jsonl" | tr -d ' ')
  eb=0; [[ -f "$RUN/stderr.log" ]] && eb=$(wc -c <"$RUN/stderr.log" | tr -d ' ')
  # reprise de la session précédente (fichier écrit par start, « none » aussi si claude l'a refusée ensuite)
  ru=""; [[ -f "$RUN/reuse" ]] && ru=$(head -c 8 "$RUN/reuse" | tr -dc 'a-z')
  case "$ru" in ok|none) ru=",\"reuse\":\"$ru\"" ;; *) ru="" ;; esac
  # vivant AVANT de lire exit_code: le wrapper écrit exit_code puis meurt; dans l'autre ordre, un run qui finit
  # entre les deux tests passerait pour « perdu »
  alive=0; [[ -f "$RUN/pid" ]] && kill -0 "$(cat "$RUN/pid")" 2>/dev/null && alive=1
  if [[ -f "$RUN/exit_code" ]]; then
    code=$(cat "$RUN/exit_code"); [[ "$code" =~ ^[0-9]+$ ]] || code=1
    st=$([[ "$code" == 0 ]] && echo done || echo failed)
    echo "{\"state\":\"$st\",\"exit_code\":$code,\"bytes\":$bytes,\"err_bytes\":$eb$ru$(work)}"
  elif (( alive )); then
    echo "{\"state\":\"running\",\"bytes\":$bytes,\"err_bytes\":$eb$ru}"
  else
    echo "{\"state\":\"lost\",\"bytes\":$bytes,\"err_bytes\":$eb$ru}"
  fi
}

# Reprise du contexte (décision du hub: reuse_session, la session d'un passage récent du même projet, même machine, même
# rôle): la session est recopiée dans le dossier des sessions de claude de CE worktree, puis continuée en copie
# (--fork-session) avec un court préambule en tête de la consigne. La copie reste après la session (une session copiée
# peut encore avoir besoin de sa source). Lancée dans un sous-shell, sans piège ERR ni -e: le moindre échec donne une
# session neuve (raison sur la sortie), jamais un démarrage raté. Sortie 0: session prête.
reuse_prep() {
  trap - ERR; set +e
  export LC_ALL=C                                         # octets: le calcul du dossier doit être celui de claude
  local sid="$1" cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}" help="" f="" src="" wtp="" dir="" dst=""
  [[ "$sid" =~ ^[A-Za-z0-9][A-Za-z0-9-]{7,79}$ ]] || { echo "identifiant de session invalide"; return 1; }
  help=$(claude --help 2>/dev/null)                       # entier: un grep -q coupé au milieu casserait le tube (pipefail)
  [[ "$help" == *--fork-session* ]] || { echo "ce claude ne sait pas continuer une session en copie (--fork-session) : mets-le à jour"; return 1; }
  for f in "$cfg"/projects/*/"$sid".jsonl; do             # la plus récente si la session a déjà été recopiée ailleurs
    if [[ -f "$f" ]] && { [[ -z "$src" ]] || [[ "$f" -nt "$src" ]]; }; then src="$f"; fi
  done
  [[ -n "$src" ]] || { echo "session $sid absente de cette machine"; return 1; }
  wtp=$(cd "$WT" && pwd -P) || { echo "dossier de travail illisible"; return 1; }
  # dossier de claude pour ce cwd: chaque caractère hors [A-Za-z0-9] devient « - ». Sûr en ASCII seulement; au-delà de 200
  # caractères, claude raccourcit le nom avec un hachage: session neuve plutôt qu'une reprise introuvable
  case "$wtp" in *[![:print:]]*) echo "chemin du dossier de travail hors ASCII"; return 1 ;; esac
  dir=${wtp//[!A-Za-z0-9]/-}
  (( ${#dir} <= 200 )) || { echo "chemin du dossier de travail trop long"; return 1; }
  dst="$cfg/projects/$dir"
  mkdir -p "$dst" || { echo "dossier des sessions impossible à créer"; return 1; }
  if [[ ! -e "$dst/$sid.jsonl" ]]; then cp "$src" "$dst/$sid.jsonl" || { echo "copie de la session impossible"; return 1; }; fi
  if [[ -d "${src%.jsonl}" && ! -e "$dst/$sid" ]]; then cp -R "${src%.jsonl}" "$dst/$sid" || { echo "copie de la session impossible"; return 1; }; fi
  cp "$RUN/prompt.txt" "$RUN/prompt.fresh.txt" || { echo "consigne illisible"; return 1; }   # si claude refuse la session
  { printf '## Nouvelle tâche (même projet)\n'
    printf 'Tu continues ta session précédente sur ce projet : garde ce que tu sais déjà (organisation du code, conventions, commandes utiles), mais ce qui suit est une NOUVELLE tâche.\n'
    printf -- "- Ta copie de travail est maintenant %s, sur la branche %s : n'utilise plus les chemins, la branche ni les fichiers .hub/ de ta tâche précédente.\n" "$wtp" "$branch"
    printf -- '- Relis un fichier avant de le modifier : le code a pu changer depuis.\n\n'
    cat "$RUN/prompt.fresh.txt"; } >"$RUN/prompt.reuse" && mv -f "$RUN/prompt.reuse" "$RUN/prompt.txt" \
    || { echo "consigne impossible à écrire"; return 1; }
  return 0
}

# Le projet se lance-t-il dans des conteneurs? (son dossier, ou un dépôt lié: $2 = lignes « nom, dossier »)
# La liste est lue jusqu'au bout, même une fois la réponse connue: s'arrêter avant coupait le tube de « cut » (dépôts liés),
# dont l'échec passait par le piège ERR du démarrage.
has_containers() {
  local d f no=1
  while IFS= read -r d; do
    for f in compose.yaml compose.yml docker-compose.yaml docker-compose.yml Dockerfile; do if [[ -n "$d" && -f "$d/$f" ]]; then no=0; fi; done
  done < <(printf '%s\n' "$1"; [[ -s "$2" ]] && cut -f2 "$2")
  return $no
}

# Un start qui échoue ne laisse rien (piège ERR). Seulement pour le script lui-même: le piège est hérité (set -E) par les
# sous-shells, « < <(…) » compris, et une commande ratée là-bas effaçait le run pendant que son démarrage continuait. Un
# échec qui compte arrive de toute façon ici. BASHPID n'existe pas dans bash 3.2: le parent d'un sh lancé d'ici le donne.
start_undo() { [[ "${BASHPID:-$(exec sh -c 'echo $PPID')}" == "$$" ]] || return 0; rm -rf "$RUN" "$STAGE"; }

# Un seul start à la fois pour un run. Sur une machine chargée, un start peut dépasser le délai du hub, qui le renvoie alors
# que le premier tourne encore ici: sans verrou, le second effaçait le dossier de run du premier, dont l'agent partait quand
# même; le hub le croyait perdu (« dossier de run absent ») et sa relance butait sur sa branche. Lien symbolique vers le pid
# de son propriétaire (création atomique, sans flock): celui d'un start mort est repris. Rendu à la sortie du script.
start_lock() {
  local l="$HUB/locks/start-$id" p
  mkdir -p "$HUB/locks"
  until ln -s "$$" "$l" 2>/dev/null; do
    p=$(readlink "$l" 2>/dev/null || true)
    if [[ -n "$p" ]] && ! kill -0 "$p" 2>/dev/null; then rm -f "$l"; fi
    sleep 0.2
  done
  trap 'rm -f "$HUB/locks/start-$id"' EXIT
}

# Le worktree du dépôt $1 qui tient la branche $2 (vide: aucun)
# awk lit TOUTE la liste: s'il s'arrêtait à la branche trouvée, git (beaucoup de worktrees) mourrait en écrivant la suite, et
# pipefail ferait échouer le démarrage sans un mot
wt_holding() { git -C "$1" worktree list --porcelain | awk -v b="branch refs/heads/$2" '/^worktree /{w=substr($0,10)} $0==b && !n++{print w}'; }
# Met en $3 un worktree du dépôt $1 sur sa branche LOCALE $2, telle quelle: ses commits, peut-être jamais poussés, ne sont
# jamais remis à zéro. Si un worktree du hub la tient encore alors que son run n'existe plus ici (dossier effacé), il est
# déplacé en $3 avec ses fichiers pas encore enregistrés; jamais celui d'un run connu, ni d'un agent qui tourne encore.
take_branch() {
  local g="$1" b="$2" to="$3" w old f
  w=$(wt_holding "$g" "$b")
  if [[ -n "$w" && ! -d "$w" ]]; then git -C "$g" worktree prune; w=""; fi
  if [[ -z "$w" ]]; then git -C "$g" worktree add "$to" "$b"; return; fi
  if [[ "$w" -ef "$to" ]]; then return 0; fi
  old=${w#*/.wt/}; old=${old#.links/}; old=${old%%/*}
  [[ "$w" == */.wt/* && "$old" =~ ^[A-Za-z0-9_-]{8,64}$ ]] || start_fail "la branche $b est ouverte dans un autre dossier de cette machine : $w"
  for f in "$HUB"/runs/*/wt; do
    if [[ -f "$f" && "$(basename "$(cat "$f")")" == "$old" ]]; then start_fail "la branche $b est deja celle de la session $old sur cette machine"; fi
  done
  # l'agent d'un run effacé: sa ligne de commande cite encore son dossier (runs/<id>/role.md)
  if pgrep -f "/runs/$old/" >/dev/null 2>&1; then start_fail "un agent travaille encore sur la branche $b (session $old) : attends qu'il finisse, puis relance"; fi
  git -C "$g" worktree move "$w" "$to"
}

start() {
  start_lock
  if [[ -d "$RUN" ]]; then                                # idempotent
    if [[ -f "$RUN/pid" || -f "$RUN/exit_code" ]]; then status; return; fi
    # annulé avant que ce start ne tourne (marque de cancel): rien n'est lancé, la marque reste (un start rejoué la revoit)
    if [[ -f "$RUN/cancel" ]]; then cat >/dev/null; rm -rf "$STAGE"; echo '{"error":"annulé avant le démarrage"}'; exit 65; fi
    # reste d'un start interrompu avant le lancement: on repart propre. Sauf la marque de cancel: écrite à cet instant même,
    # elle serait effacée et l'agent partirait malgré l'annulation; gardée, elle est relue juste avant le lancement
    find "$RUN" -mindepth 1 -maxdepth 1 ! -name cancel -exec rm -rf {} +
  fi
  mkdir -p "$RUN"; trap start_undo ERR                    # un start qui échoue ne laisse rien
  cat >"$RUN/task.json"
  kind=$(jq -r '.kind // "agent"' "$RUN/task.json")
  repo=$(jq -r .repo "$RUN/task.json"); branch=$(jq -r .branch "$RUN/task.json")
  base=$(jq -r '.base // empty' "$RUN/task.json"); role=$(jq -r '.role // "none"' "$RUN/task.json")
  script=$(jq -r '.script // "none"' "$RUN/task.json")
  wt_of=$(jq -r '.wt_of // empty' "$RUN/task.json"); detach=$(jq -r '.detach // false' "$RUN/task.json")
  model=$(jq -r '.model // empty' "$RUN/task.json")
  mre='^[a-z0-9][]a-z0-9.[-]{0,63}$'                      # alias (sonnet) ou nom complet, suffixe [1m] permis
  [[ -z "$model" || "$model" =~ $mre ]] || start_fail "modele invalide"
  effort=$(jq -r '.effort // empty' "$RUN/task.json")
  [[ -z "$effort" || "$effort" =~ ^(low|medium|high|xhigh|max)$ ]] || start_fail "effort invalide"
  [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$role" =~ ^[a-z0-9_-]+$ && "$script" =~ ^[a-z0-9_-]+$ ]] || start_fail "parametres invalides"
  # ni « origin/… », « refs/… », « remotes/… » ni HEAD: une branche locale origin/main masquerait la vraie sur ce serveur
  okbr() { [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$ && "$1" != *..* && ! "$1" =~ ^(origin|refs|remotes)/ && "/$1/" != */HEAD/* ]]; }
  okbr "$branch" || start_fail "branche invalide"
  [[ -z "$base" ]] || okbr "$base" || start_fail "branche de base invalide"
  # branches de base par dépôt (réglages du projet, base de la tâche, branche par défaut vue par le hub): validées ici
  [[ "$(jq -r '(.bases // {}) | type' "$RUN/task.json")" == object ]] || start_fail "bases invalides"
  while IFS=$'\t' read -r k v; do
    [[ "$k" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$k" != *..* ]] && okbr "$v" || start_fail "branche de base invalide"
  done < <(jq -r '(.bases // {}) | to_entries[] | "\(.key)\t\(.value)"' "$RUN/task.json")
  rolefile=""
  if [[ "$kind" == script ]]; then
    [[ -x "$HUB/scripts/$script.sh" ]] || start_fail "script inconnu"
  elif [[ "$kind" == agent ]]; then
    rolefile="$BRAINS/global/claude/roles/$role.md"
    [[ -f "$rolefile" ]] || start_fail "rôle inconnu sur cette machine : $role (Brains pas à jour ? publie-les depuis l'onglet Brains)"
  else
    start_fail "kind invalide"
  fi
  # arguments d'un script (ex: branches à fusionner pour une équipe), un par ligne, validés ici
  if [[ "$(jq -r '(.args // []) | length' "$RUN/task.json")" -gt 0 ]]; then
    [[ "$kind" == script ]] || start_fail "args reserves aux scripts"
    [[ "$(jq -r '.args | length' "$RUN/task.json")" -le 50 ]] || start_fail "trop d'arguments"
    jq -r '.args[] | tostring' "$RUN/task.json" >"$RUN/args"
    while IFS= read -r a; do
      [[ "$a" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$ && "$a" != *..* ]] || start_fail "argument invalide"
    done <"$RUN/args"
  fi
  # d'où part une nouvelle branche dans le dépôt $2 (dossier $1), en référence complète (rien ne la masque):
  #  1. la branche de départ demandée ($base: celle du workflow pour les devs d'une équipe, la base choisie pour la tâche),
  #     si origin l'a dans ce dépôt;
  #  2. sinon la branche de base de ce dépôt donnée par le hub (.bases: réglages du projet, base de la tâche, branche par
  #     défaut): elle doit exister, jamais une autre en silence;
  #  3. sinon la branche par défaut du dépôt: origin/HEAD (posé par git clone, relu sur origin s'il manque), main, master.
  # En échec: la raison, sans « refs/ » devant (le démarrage est refusé avec elle). Jamais un code d'erreur: dans « $(…) »,
  # le piège ERR (hérité, set -E) effacerait le run avant que la raison soit lue.
  from_ref() {
    local g="$1" n="$2" b r
    if [[ -n "$base" ]] && git -C "$g" show-ref --verify --quiet "refs/remotes/origin/$base"; then echo "refs/remotes/origin/$base"; return 0; fi
    b=$(jq -r --arg n "$n" '(.bases // {})[$n] // empty' "$RUN/task.json")
    if [[ -n "$b" ]]; then
      git -C "$g" show-ref --verify --quiet "refs/remotes/origin/$b" && { echo "refs/remotes/origin/$b"; return 0; }
      echo "branche de base $b absente de $n sur origin : choisis-en une autre (Reglages du projet, ou la tache)"; return 0
    fi
    r=$(git -C "$g" symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null || true)
    if [[ -z "$r" ]]; then git -C "$g" remote set-head origin --auto >/dev/null 2>&1 || true; r=$(git -C "$g" symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null || true); fi
    if [[ "$r" == refs/remotes/origin/* && "$r" != refs/remotes/origin/HEAD ]] && git -C "$g" show-ref --verify --quiet "$r"; then echo "$r"; return 0; fi
    for b in main master; do git -C "$g" show-ref --verify --quiet "refs/remotes/origin/$b" && { echo "refs/remotes/origin/$b"; return 0; }; done
    echo "branche par defaut de $n introuvable sur origin : choisis la branche de base (Reglages du projet)"
  }
  # dépôts liés du projet (front d'un back…), vérifiés AVANT tout worktree: un refus ne laisse ni dossier ni branche. Leur
  # branche de base aussi (une branche absente de l'un d'eux part de la sienne): choisie ici, avant de rien créer.
  links=(); lfrom=()
  if [[ -z "$wt_of" ]]; then
    nl=$(jq -r '(.links // []) | length' "$RUN/task.json")
    [[ "$nl" =~ ^[0-9]+$ ]] && (( nl <= 5 )) || start_fail "trop de depots lies (5 au plus)"
    while IFS= read -r L; do
      [[ -n "$L" ]] || continue
      [[ "$L" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$L" != *..* && "$L" != "$repo" ]] || start_fail "depot lie invalide"
      [[ -d "$WORK/$L/.git" ]] || start_fail "depot lie $L absent sur cette machine : clone-le depuis le hub (Reglages du projet, Depots lies)"
      links+=("$L")
    done < <(jq -r '(.links // [])[] | tostring' "$RUN/task.json")
    for L in ${links[@]+"${links[@]}"}; do
      f=none
      if [[ ! -e "$WORK/.wt/.links/$id/$L/.git" ]]; then  # un start rejoué retrouve le sien
        git -C "$WORK/$L" fetch origin --prune
        if ! git -C "$WORK/$L" show-ref --verify --quiet "refs/remotes/origin/$branch" \
           && { [[ "$detach" == true ]] || ! git -C "$WORK/$L" show-ref --verify --quiet "refs/heads/$branch"; }; then
          f=$(from_ref "$WORK/$L" "$L"); [[ "$f" == refs/* ]] || start_fail "${f:0:300}"
        fi
      fi
      lfrom+=("$f")
    done
  fi
  if [[ -n "$wt_of" ]]; then                              # reprise (réponse, boucle): même worktree
    [[ "$wt_of" =~ ^[A-Za-z0-9_-]{8,64}$ && -f "$HUB/runs/$wt_of/wt" ]] || start_fail "wt_of invalide"
    WT=$(cat "$HUB/runs/$wt_of/wt"); [[ -d "$WT" ]] || start_fail "worktree absent"
  else
    WT="$WORK/.wt/$id"
    git -C "$WORK/$repo" fetch origin --prune
    # références complètes: une branche locale nommée « origin/… » (créée à la main) ne peut pas les masquer.
    # --no-track puis le suivi réglé au mieux: il s'écrit dans .git/config, que les runs voisins écrivent au même instant
    # (push -u d'un dev, worktree d'un autre): « could not lock config file » ne doit pas faire échouer le démarrage
    if [[ "$detach" != true && -n "$(wt_holding "$WORK/$repo" "$branch")" ]]; then
      take_branch "$WORK/$repo" "$branch" "$WT"           # worktree resté d'un start interrompu ou d'un run effacé
      git -C "$WT" merge -q --ff-only "refs/remotes/origin/$branch" >/dev/null 2>&1 || true   # en retard sur origin: rattrapée
    elif git -C "$WORK/$repo" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
      if [[ "$detach" == true ]]; then git -C "$WORK/$repo" worktree add --detach "$WT" "refs/remotes/origin/$branch"
      else git -C "$WORK/$repo" worktree add --no-track -B "$branch" "$WT" "refs/remotes/origin/$branch"
        git -C "$WT" branch -q --set-upstream-to="refs/remotes/origin/$branch" 2>/dev/null || true; fi
    else
      [[ "$detach" == true ]] && start_fail "branche absente (detach)"   # ne jamais tester la base à la place du code
      if git -C "$WORK/$repo" show-ref --verify --quiet "refs/heads/$branch"; then
        take_branch "$WORK/$repo" "$branch" "$WT"         # déjà là mais jamais poussée: reprise telle quelle
      else
      # branche de tâche jamais poussée: elle part de la branche de base de ce dépôt
      from=$(from_ref "$WORK/$repo" "$repo"); [[ "$from" == refs/* ]] || start_fail "${from:0:300}"
      git -C "$WORK/$repo" worktree add --no-track -b "$branch" "$WT" "$from"
      git -C "$WT" branch -q --set-upstream-to="$from" 2>/dev/null || true
      fi
    fi
  fi
  echo "$WT" >"$RUN/wt"
  # Dépôts liés du projet (front d'un back…): un worktree par dépôt, sur la même branche, dans $WORK/.wt/.links/<run>/<dépôt>.
  # Une reprise (wt_of) garde ceux de son worktree. Liste « dépôt<TAB>chemin » par ligne dans $RUN/links (push, commit,
  # fusion d'équipe et cleanup la suivent).
  if [[ -n "$wt_of" ]]; then
    if [[ -f "$HUB/runs/$wt_of/links" ]]; then cp "$HUB/runs/$wt_of/links" "$RUN/links"; fi
  else
    i=0
    for L in ${links[@]+"${links[@]}"}; do
      LW="$WORK/.wt/.links/$id/$L"; from="${lfrom[$i]:-none}"; i=$((i + 1))
      if [[ ! -e "$LW/.git" ]]; then                       # un start rejoué retrouve le sien
        mkdir -p "$WORK/.wt/.links/$id"
        if [[ "$detach" != true && -n "$(wt_holding "$WORK/$L" "$branch")" ]]; then
          take_branch "$WORK/$L" "$branch" "$LW"
          git -C "$LW" merge -q --ff-only "refs/remotes/origin/$branch" >/dev/null 2>&1 || true
        elif git -C "$WORK/$L" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
          if [[ "$detach" == true ]]; then git -C "$WORK/$L" worktree add --detach "$LW" "refs/remotes/origin/$branch"
          else git -C "$WORK/$L" worktree add --no-track -B "$branch" "$LW" "refs/remotes/origin/$branch"
            git -C "$LW" branch -q --set-upstream-to="refs/remotes/origin/$branch" 2>/dev/null || true; fi
        elif [[ "$detach" != true ]] && git -C "$WORK/$L" show-ref --verify --quiet "refs/heads/$branch"; then
          # branche déjà là mais jamais poussée (aucun commit dans ce dépôt): reprise telle quelle, jamais remise à zéro
          take_branch "$WORK/$L" "$branch" "$LW"
        else
          # la branche de base de CE dépôt (la sienne, pas forcément celle du projet), choisie avant tout worktree
          [[ "$from" != none ]] || start_fail "branche de base de $L inconnue"
          # testeur (copie détachée) et branche absente de ce dépôt: la tâche n'y a rien changé, sa base telle quelle
          if [[ "$detach" == true ]]; then git -C "$WORK/$L" worktree add --detach "$LW" "$from"
          else git -C "$WORK/$L" worktree add --no-track -b "$branch" "$LW" "$from"
            git -C "$LW" branch -q --set-upstream-to="$from" 2>/dev/null || true; fi
        fi
      fi
      printf '%s\t%s\n' "$L" "$LW" >>"$RUN/links"
    done
  fi
  mkdir -p "$WT/.hub"; rm -f "$WT/.hub/question.json"
  # images jointes par l'humain: dans .hub/attachments/ du worktree (jamais commitées: .hub/ est exclu de git)
  if [[ -d "$STAGE" ]]; then
    mkdir -p "$WT/.hub/attachments"
    for f in "$STAGE"/*; do if [[ -f "$f" ]]; then mv -f "$f" "$WT/.hub/attachments/"; fi; done
    rm -rf "$STAGE"
  fi
  # verdict: effacé pour un nouveau passage (pas de résidu), gardé quand la session continue le même passage (après une
  # autorisation, une réponse, une discussion): sinon le verdict déjà écrit disparaît avant que le hub le lise
  [[ "$(jq -r '.continue // false' "$RUN/task.json")" == true ]] || rm -f "$WT/.hub/verdict.json"
  ex=$(git -C "$WT" rev-parse --git-path info/exclude)
  grep -qxF '.hub/' "$ex" 2>/dev/null || echo '.hub/' >>"$ex"
  jq -r '.prompt // ""' "$RUN/task.json" >"$RUN/prompt.txt"
  allowed=$(jq -r '(.allowedTools // []) | join(",")' "$RUN/task.json")
  resume=$(jq -r '.resume // empty' "$RUN/task.json")
  # mode auto: l'agent lance ses commandes lui-même, claude bloque ce qui est dangereux (règles du hub dans auto_mode) et
  # refuse toujours les outils de denyTools. Sans lui: seulement les outils autorisés
  automode=""; deny=""
  # outils refusés d'office, aussi sans le mode auto (mode debug: un agent qui regarde ne clique pas)
  [[ "$kind" == agent ]] && deny=$(jq -r '(.denyTools // []) | join(",")' "$RUN/task.json")
  if [[ "$kind" == agent && "$(jq -r '.permission // empty' "$RUN/task.json")" == auto ]]; then
    # hubFilesOnly (testeur, relecteur): un hook refuse d'écrire ailleurs que dans .hub/ (son verdict, sa question)
    only='jq -e --arg w "$WT/.hub/" '"'"'(.cwd + "/.hub/") as $c | (.tool_input.file_path // .tool_input.notebook_path // "") | (startswith($w) or startswith($c)) and (contains("/../") | not)'"'"' >/dev/null || { echo "Cette étape ne change pas le code du projet : écris seulement dans .hub/." >&2; exit 2; }'
    automode=$(jq -c --arg only "$only" '{autoMode: (.auto_mode // {})} + (if .hubFilesOnly == true then {hooks: {PreToolUse: [{matcher: "Edit|MultiEdit|Write|NotebookEdit", hooks: [{type: "command", command: $only}]}]}} else {} end)' "$RUN/task.json"); deny=$(jq -r '(.denyTools // []) | join(",")' "$RUN/task.json")
  fi
  # MCP: le hub n'envoie que des NOMS de serveurs; la définition vient de la config appliquée localement (mcp-apply).
  mcp_cfg=""
  if [[ "$kind" == agent ]] && [[ "$(jq -r '(.mcp // []) | length' "$RUN/task.json")" -gt 0 ]]; then
    [[ -f "$HUB/mcp-state/config.json" ]] || start_fail "mcp non appliqué sur ce nœud"
    while IFS= read -r m; do
      [[ "$m" =~ ^[a-z][a-z0-9_-]{0,31}$ ]] || start_fail "mcp invalide"
      jq -e --arg m "$m" '.mcpServers[$m]' "$HUB/mcp-state/config.json" >/dev/null || start_fail "mcp inconnu: $m"
    done < <(jq -r '.mcp[]' "$RUN/task.json")
    jq -c --slurpfile t "$RUN/task.json" '{mcpServers: (.mcpServers | with_entries(select(.key as $k | $t[0].mcp | index($k))))}' "$HUB/mcp-state/config.json" >"$RUN/mcp.json"
    chmod 600 "$RUN/mcp.json"; mcp_cfg="$RUN/mcp.json"
  fi
  # Agent: skills de SON rôle (bibliothèque de Brains, chargés comme plugin de la session) et dépôts en plus à lire.
  plugin=""; adddirs=""
  if [[ "$kind" == agent ]]; then
    cp "$rolefile" "$RUN/role.md"; rolefile="$RUN/role.md"
    roleconf="$BRAINS/global/claude/roles/$role.json"
    if [[ -f "$roleconf" ]]; then
      jq -e . "$roleconf" >/dev/null 2>&1 || start_fail "config du role illisible: $role.json"
      while IFS= read -r s; do
        [[ "$s" =~ ^[a-z0-9][a-z0-9_-]{0,63}$ ]] || start_fail "skill invalide"
        [[ -f "$BRAINS/global/claude/library/$s/SKILL.md" ]] || start_fail "skill absent de la bibliotheque (Brains pas synchronises ?): $s"
        if [[ -z "$plugin" ]]; then
          plugin="$RUN/plugin"; mkdir -p "$plugin/.claude-plugin" "$plugin/skills"
          jq -nc --arg n "hub-$role" --arg r "$role" '{name:$n, version:"1.0.0", description:("Skills du role " + $r + " (sys-hub)")}' >"$plugin/.claude-plugin/plugin.json"
          printf '\n## Skills de ton rôle\nTu as ces skills (outil Skill). Utilise-les quand la tâche s'"'"'y prête :\n' >>"$rolefile"
        fi
        cp -R "$BRAINS/global/claude/library/$s" "$plugin/skills/$s"; rm -f "$plugin/skills/$s/.source.json"
        desc=$(awk 'f&&/^[ \t]/{sub(/^[ \t]+/,""); printf "%s ", $0; next} f{exit} /^description:/{v=$0; sub(/^description:[ ]*/,"",v); if (v ~ /^[>|][-+]?$/) {f=1; next} print v; exit}' "$plugin/skills/$s/SKILL.md" | tr -d '"' | cut -c1-300)
        printf -- '- %s : %s\n' "$s" "$desc" >>"$rolefile"
      done < <(jq -r '(.skills // [])[]' "$roleconf")
      first=1
      while IFS= read -r rp; do
        [[ "$rp" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$rp" != "$repo" ]] || continue
        if [[ -f "$RUN/links" ]] && cut -f1 "$RUN/links" | grep -qxF -- "$rp"; then continue; fi   # déjà là, à modifier
        if [[ -e "$WORK/$rp/.git" ]]; then
          adddirs+="$WORK/$rp"$'\n'
          (( first )) && printf '\n## Autres dépôts que tu peux lire\n' >>"$rolefile"; first=0
          printf -- '- %s (projet %s, sur sa branche principale : référence, ne le modifie pas)\n' "$WORK/$rp" "$rp" >>"$rolefile"
        else
          echo "depot $rp absent sur cette machine: ignore (ajoute-le depuis le hub)" >>"$RUN/start.log"
        fi
      done < <(jq -r '(.repos // [])[]' "$roleconf")
    fi
    [[ -n "$plugin" ]] && allowed="${allowed:+$allowed,}Skill"
  fi
  # dépôts liés: ouverts à l'agent (--add-dir) et décrits dans sa consigne; un script les trouve dans $HUB_LINKS
  if [[ -s "$RUN/links" ]]; then
    export HUB_LINKS="$RUN/links"
    while IFS=$'\t' read -r L LW; do [[ -d "$LW" ]] && adddirs+="$LW"$'\n'; done <"$RUN/links"
    if [[ "$kind" == agent ]]; then
      { printf '\n## Dépôts liés du projet (à modifier aussi)\n'
        printf 'Ce projet a plusieurs dépôts. Ton dossier courant est le dépôt %s ; les autres sont à côté, sur la même branche %s :\n' "$repo" "$branch"
        while IFS=$'\t' read -r L LW; do printf -- '- %s : %s\n' "$L" "$LW"; done <"$RUN/links"
        printf -- "- Modifie chacun là où la tâche le demande (ex. l'API et le front ensemble) et commite dans chaque dépôt modifié, comme dans le tien (git -C <chemin> ...).\n"
        printf -- "- Le hub pousse ta branche dans chaque dépôt qui a des commits, et ouvre la pull request dans chacun.\n"; } >>"$rolefile"
    fi
  fi
  # projet PHP ou Laravel (ce dépôt ou un dépôt lié): ce qui n'est pas dans Git, comment tester, et ce que la relecture lance
  if [[ "$kind" == agent && -n "$rolefile" && -f "$HUB/bin/php.sh" ]]; then
    . "$HUB/bin/php.sh"
    while IFS=$'\t' read -r L LW; do
      [[ -d "$LW" ]] || continue; IFS=$'\t' read -r pk pd < <(php_where "$LW") || continue; [[ -n "${pk:-}" && ( "$pk" == laravel || -f "$LW/composer.json" ) ]] || continue
      php_brief "$L" "$LW" "$pk" "$pd" >>"$rolefile"
    done < <(printf '%s\t%s\n' "$repo" "$WT"; [[ -s "$RUN/links" ]] && cat "$RUN/links")
  fi
  # Docker partagé (VM dédiée, accès donné depuis le hub): les conteneurs de l'agent tournent là-bas, au nom de son
  # workflow; le hub les fait supprimer quand plus aucun agent de ce workflow ne travaille. L'application d'une relecture
  # (script preview avec « app ») y tourne aussi, au nom de son run: supprimée quand la relecture est décidée.
  app=$(jq -r '.app // empty' "$RUN/task.json")
  [[ -z "$app" || ( "$kind" == script && "$script" == preview && "$app" =~ ^[a-z0-9][a-z0-9_-]{0,39}$ ) ]] || start_fail "application invalide"
  dock=0
  if [[ ( "$kind" == agent || -n "$app" ) && -f "$HUB/docker/env" ]] && grep -qx 'DOCKER_HOST=ssh://syshub-docker' "$HUB/docker/env"; then
    owner=$(jq -r '.owner // empty' "$RUN/task.json"); [[ "$owner" =~ ^[pr]_[a-z0-9]{6,40}$ ]] || owner="$id"
    daddr=$(sed -n 's/^HUB_DOCKER_ADDR=\([A-Za-z0-9.-]\{1,253\}\)$/\1/p' "$HUB/docker/env" | head -1)
    export DOCKER_HOST=ssh://syshub-docker HUB_DOCKER_OWNER="$owner" COMPOSE_PROJECT_NAME="hub-$owner" HUB_DOCKER_ADDR="$daddr"; dock=1
  fi
  # la relecture lit la recette de son projet dans les Brains (projects/<projet>/review.compose.yaml), s'il en a une
  if [[ -n "$app" ]]; then export HUB_PREVIEW_APP="$app" HUB_BRANCH="$branch" HUB_PROJECT="$repo" HUB_BRAINS="$BRAINS"; fi
  # mode debug: lu puis effacé par le script (il peut contenir des clés de test)
  if [[ "$kind" == script && -f "$DEBUGF" ]]; then mv -f "$DEBUGF" "$RUN/debug.json"; chmod 600 "$RUN/debug.json"; export HUB_DEBUG="$RUN/debug.json"
  elif [[ "$kind" == script && "$(jq -r '.debug // false' "$RUN/task.json")" == true ]]; then export HUB_DEBUG="$RUN/debug.json"; fi   # absents: le script refuse
  if [[ "$kind" == agent && $dock == 1 ]]; then
    cat >>"$rolefile" <<DOCK

## Docker (VM partagée)
\`docker\` et \`docker compose\` marchent ici, mais les conteneurs tournent sur une VM dédiée (${daddr:-la VM Docker}), pas sur cette machine.
- \`docker compose up -d\` : le nom du projet est déjà réglé (\$COMPOSE_PROJECT_NAME). Pour une 2e pile : \`-p "\$COMPOSE_PROJECT_NAME-<nom>"\`.
- \`docker run\` : ajoute toujours \`--label syshub.owner=\$HUB_DOCKER_OWNER\` (sinon le conteneur est supprimé comme orphelin).
- Le disque est celui de la VM : pas de dossier monté depuis cette machine (\`-v ./x:/y\`). Construis une image (\`build:\` dans compose envoie le dossier) ou utilise \`docker cp\`.
- Les ports publiés sont sur la VM : \`http://\$HUB_DOCKER_ADDR:<port>\`. Laisse Docker choisir le port côté VM (\`ports: ["80"]\`, puis \`docker compose port\`) pour ne pas gêner les autres agents.
- Quand plus aucun agent de ton workflow ne travaille, le hub arrête et supprime tes conteneurs : n'y garde rien d'important.
- L'application que l'humain teste à la relecture, c'est le hub qui la construit et la lance, avec ta branche, à chaque relecture. Si on te demande de la relancer, commite tes changements et termine : la prochaine relecture la relance.
DOCK
  # pas d'accès ici, et un projet à conteneurs: sans le savoir, l'agent cherche la VM par ssh, puis demande une clé à l'humain
  elif [[ "$kind" == agent && -n "$rolefile" ]] && has_containers "$WT" "$RUN/links"; then
    cat >>"$rolefile" <<'NODOCK'

## Docker : pas sur cette machine
Ce projet se lance dans des conteneurs, mais le hub n'a donné à cette machine l'accès à aucune VM Docker. C'est normal, ta mission n'en a pas besoin.
- L'application que l'humain teste à la relecture, c'est le hub qui la construit et la lance, avec ta branche, sur une machine qui a Docker. Il le refait à chaque relecture.
- Si on te demande de relancer Docker ou l'application : corrige ce qui l'empêche de démarrer s'il y a quelque chose dans le code, commite et termine. La prochaine relecture la relance. Ne pose pas de question pour ça.
- N'essaie pas de joindre une VM Docker (ssh, ports 2375 ou 2376), et ne demande jamais un accès, une clé SSH ou une autorisation pour elle : seul le hub donne cet accès.
- Vérifie sans conteneur (tests du projet, serveur lancé ici), et dis dans ton résumé ce que tu n'as pas pu vérifier.
NODOCK
  fi
  # Navigateur de test (conteneur sur la VM Docker, démarré par le hub): Playwright MCP lancé DANS ce conteneur par
  # « docker exec », relié à son Chromium; l'humain voit le même navigateur en direct dans le hub.
  bctr=$(jq -r '.browser_container // empty' "$RUN/task.json")
  if [[ "$kind" == agent && -n "$bctr" ]]; then
    [[ "$bctr" =~ ^syshub-browser-r_[a-z0-9]{6,40}$ ]] || start_fail "navigateur invalide"
    [[ "${DOCKER_HOST:-}" == ssh://syshub-docker ]] || start_fail "navigateur de test: cette machine n'a pas accès à la VM Docker (Infrastructure → VM Docker → Donner l'accès)"
    srv=$(jq -nc --arg c "$bctr" '{command:"docker", args:["exec","-i",$c,"hub-browser-mcp","--cdp-endpoint","http://127.0.0.1:9222"], env:{DOCKER_HOST:"ssh://syshub-docker"}}')
    if [[ -n "$mcp_cfg" ]]; then jq -c --argjson s "$srv" '.mcpServers.hubbrowser = $s' "$mcp_cfg" >"$mcp_cfg.tmp" && mv "$mcp_cfg.tmp" "$mcp_cfg"
    else jq -nc --argjson s "$srv" '{mcpServers:{hubbrowser:$s}}' >"$RUN/mcp.json"; mcp_cfg="$RUN/mcp.json"; fi
    chmod 600 "$mcp_cfg"; allowed="${allowed:+$allowed,}mcp__hubbrowser__*"
    cat >>"$rolefile" <<BROW

## Navigateur de test (en direct)
Tu as un vrai navigateur (Chromium) pour tester ce que tu construis : outils \`mcp__hubbrowser__*\` (browser_navigate, browser_snapshot, browser_click, browser_type, browser_take_screenshot…). L'humain voit ce navigateur en direct dans le hub et peut prendre la main : décris ce que tu vérifies.
- Il tourne dans un conteneur de la VM Docker ($bctr), pas sur cette machine : \`localhost\` y désigne le conteneur du navigateur.
- Pour ouvrir l'app que tu lances avec \`docker compose\` : relie le navigateur au réseau de ta pile, \`docker network connect "\${COMPOSE_PROJECT_NAME}_default" $bctr\`, puis \`http://<service>:<port>\` ; ou un port publié : \`http://host.docker.internal:<port>\`.
- Une app lancée seulement sur cette machine (npm run dev) n'est pas joignable depuis le navigateur : lance-la dans Docker.
BROW
  fi
  # Session précédente du projet à continuer (décision du hub), seulement pour une session neuve dans un nouveau worktree,
  # une fois le démarrage accepté. Résultat dans $RUN/reuse (ok | none, lu par status), la raison d'un « none » dans start.log.
  reuse_sid=$(jq -r '.reuse_session // empty | tostring' "$RUN/task.json"); reuse_ok=0; why=""
  if [[ "$kind" == agent && -n "$reuse_sid" ]]; then
    if [[ -n "$resume" || -n "$wt_of" ]]; then why="la tâche reprend déjà une session"
    elif why=$(reuse_prep "$reuse_sid"); then reuse_ok=1; fi
    if (( reuse_ok )); then echo ok >"$RUN/reuse"
    else echo none >"$RUN/reuse"; printf 'session précédente non reprise : %s\n' "${why:-raison inconnue}" >>"$RUN/start.log"; fi
  fi
  (( reuse_ok )) || reuse_sid=""
  # annulé pendant ce démarrage (marque écrite par cancel): le worktree reste (une relance le reprend), claude ne part pas
  if [[ -f "$RUN/cancel" ]]; then
    trap - ERR; : >>"$RUN/stream.jsonl"; echo 130 >"$RUN/exit_code.tmp" && mv -f "$RUN/exit_code.tmp" "$RUN/exit_code"
    status; return
  fi
  git_ident "$WT"                                         # l'agent commite sous cette identité (ou le repli)
  export WT RUN allowed automode deny resume rolefile kind script HUB mcp_cfg plugin adddirs model effort reuse_sid
  set -m                                                  # job control: groupe de processus propre, SIGINT non ignoré
  nohup bash -c '
    trap : INT                                            # le wrapper survit au SIGINT et écrit exit_code
    cd "$WT"
    if [[ -f "$RUN/cancel" ]]; then (exit 130)            # annulé pendant le lancement: claude ne démarre pas
    elif [[ "$kind" == script ]]; then
      [[ -f "$RUN/args" ]] && export HUB_ARGS="$RUN/args"
      "$HUB/scripts/$script.sh" >"$RUN/stream.jsonl" 2>"$RUN/stderr.log"
    elif [[ -n "$effort" ]] && ! claude --help 2>/dev/null | grep -q -- "--effort"; then
      # claude trop ancien pour --effort: la session ne part pas, la raison est dans stderr (vue dans le hub)
      : >"$RUN/stream.jsonl"
      echo "effort $effort: cette version de claude ne connait pas --effort. Mets Claude Code a jour sur cette machine (claude update), ou remets l effort sur Par defaut dans le workflow." >"$RUN/stderr.log"
      (exit 2)
    else
      mkargs() {                                          # $1: consigne; $2: session précédente à continuer en copie (ou vide)
        args=(-p "$(cat "$1")" --output-format stream-json --verbose
              --allowedTools "$allowed" --permission-prompts none
              --append-system-prompt-file "$rolefile")
        [[ -n "$automode" ]] && args+=(--permission-mode auto --settings "$automode")
        [[ -n "$deny" ]] && args+=(--disallowedTools "$deny")
        [[ -n "$resume" ]] && args+=(--resume "$resume")
        [[ -n "$2" ]] && args+=(--resume "$2" --fork-session)
        [[ -n "$model" ]] && args+=(--model "$model")
        [[ -n "$effort" ]] && args+=(--effort "$effort")
        [[ -n "$mcp_cfg" ]] && args+=(--mcp-config "$mcp_cfg" --strict-mcp-config)
        [[ -n "$plugin" ]] && args+=(--plugin-dir "$plugin")
        while IFS= read -r d; do [[ -n "$d" ]] && args+=(--add-dir "$d"); done <<<"$adddirs"
      }
      # session neuve de secours, préparée avant mcp.env (qui pourrait redéfinir ces variables)
      if [[ -n "$reuse_sid" ]]; then mkargs "$RUN/prompt.fresh.txt" ""; fresh=("${args[@]}"); fi
      mkargs "$RUN/prompt.txt" "$reuse_sid"
      # secrets des serveurs MCP: fichier LOCAL a la machine (jamais envoye par le hub), charge seulement sil existe
      if [[ -n "$mcp_cfg" && -f "$HUB/mcp.env" ]]; then set -a; . "$HUB/mcp.env"; set +a; fi
      # annulé pendant cette préparation: le SIGINT est déjà passé (ignoré par ce wrapper), claude ne doit pas partir
      if [[ -f "$RUN/cancel" ]]; then : >"$RUN/stream.jsonl"; code=130; reuse_sid=""
      else claude "${args[@]}" >"$RUN/stream.jsonl" 2>"$RUN/stderr.log"; code=$?; fi
      # session copiée refusée par claude (introuvable…) avant même de démarrer (code 1, pas de init): rien n a été fait,
      # on repart d une session neuve avec la consigne d origine; status dira alors reuse none. Flux en ajout: le hub a pu
      # déjà lire ce que le premier essai avait écrit (ses positions de lecture restent justes)
      if [[ -n "$reuse_sid" && $code == 1 ]] && ! grep -qF "\"subtype\":\"init\"" "$RUN/stream.jsonl" 2>/dev/null; then
        echo none >"$RUN/reuse"; echo "session précédente refusée par claude : nouvelle session" >>"$RUN/start.log"
        claude "${fresh[@]}" >>"$RUN/stream.jsonl" 2>>"$RUN/stderr.log"; code=$?
      fi
      (exit $code)
    fi
    echo $? >"$RUN/exit_code.tmp" && mv -f "$RUN/exit_code.tmp" "$RUN/exit_code"   # atomique: jamais lu à moitié écrit
  ' >/dev/null 2>&1 </dev/null &
  echo $! >"$RUN/pid"; set +m; trap - ERR
  # cancel écrit sa marque PUIS lit le pid; ici le pid est écrit PUIS la marque relue: l'un des deux voit l'autre
  if [[ -f "$RUN/cancel" ]]; then kill -INT -- "-$(cat "$RUN/pid")" 2>/dev/null || true; fi
  status
}

case "$cmd" in
  start)    start ;;
  status)   status ;;
  tail)     tail -c +"$((arg + 1))" "$RUN/stream.jsonl" ;;   # le hub ne consomme que les lignes complètes
  stderr)   [[ -f "$RUN/stderr.log" ]] && tail -c +"$((arg + 1))" "$RUN/stderr.log" | head -c 65536 || true ;;
  artifact) f="$(wt)/.hub/$arg"
            [[ -f "$f" ]] || { echo '{"missing":true}'; exit 3; }
            head -c 2000000 "$f" ;;                         # ARTIFACT_MAX du hub (runs.ts)
  cancel)   # la marque d'abord: un start pas encore lancé (ou en cours) la voit et ne lance pas claude, ou l'arrête aussitôt
            mkdir -p "$RUN"; : >"$RUN/cancel"
            pid=$(cat "$RUN/pid" 2>/dev/null || true)
            if [[ "$pid" =~ ^[0-9]+$ ]]; then
              kill -INT -- "-$pid" 2>/dev/null || true
              for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
              kill -0 "$pid" 2>/dev/null && kill -TERM -- "-$pid" 2>/dev/null || true
            fi
            echo '{"cancelled":true}' ;;
  attach)   # image jointe (base64 sur stdin) pour le prochain start de ce run; nom revalidé, taille plafonnée
            [[ "$arg" =~ ^[0-9]{1,2}-[a-z0-9]{4,16}\.(png|jpg|gif|webp)$ ]] || { echo "nom d'image invalide" >&2; exit 64; }
            if [[ -f "$RUN/pid" || -f "$RUN/exit_code" ]]; then cat >/dev/null; echo '{"attached":false,"reason":"run déjà démarré"}'; exit 0; fi
            mkdir -p "$STAGE"; chmod 700 "$HUB/attach" "$STAGE" 2>/dev/null || true
            # dépôts abandonnés (hub tombé entre « attach » et « start »): plus d'un jour, effacés
            find "$HUB/attach" -mindepth 1 -maxdepth 1 -type d -mtime +1 -exec rm -rf {} + 2>/dev/null || true
            tmp="$STAGE/.$arg.$$"
            head -c 7100000 >"$tmp.b64"                     # 5 Mo en base64, et un peu de marge
            # base64 -d (GNU, BusyBox, macOS récent) sinon -D (ancien macOS)
            if ! base64 -d <"$tmp.b64" >"$tmp" 2>/dev/null && ! base64 -D <"$tmp.b64" >"$tmp" 2>/dev/null; then
              rm -f "$tmp" "$tmp.b64"; echo "image illisible (base64)" >&2; exit 65
            fi
            rm -f "$tmp.b64"; size=$(wc -c <"$tmp" | tr -d ' ')
            if (( size < 8 || size > 5242880 )); then rm -f "$tmp"; echo "image vide ou trop grosse ($size octets)" >&2; exit 65; fi
            mv -f "$tmp" "$STAGE/$arg"
            printf '{"attached":true,"size":%s}\n' "$size" ;;
  debug-env) # mode debug: JSON sur stdin, gardé pour ce compte seulement jusqu'au start
            if [[ -f "$RUN/pid" || -f "$RUN/exit_code" ]]; then cat >/dev/null; echo '{"stored":false,"reason":"run déjà démarré"}'; exit 0; fi
            mkdir -p "$HUB/debug"; chmod 700 "$HUB/debug"
            find "$HUB/debug" -mindepth 1 -maxdepth 1 -type f -mtime +1 -delete 2>/dev/null || true
            (umask 077; head -c 300000 >"$DEBUGF.tmp")
            jq -e 'type == "object"' "$DEBUGF.tmp" >/dev/null 2>&1 || { rm -f "$DEBUGF.tmp"; echo "réglages illisibles" >&2; exit 65; }
            mv -f "$DEBUGF.tmp" "$DEBUGF"; echo '{"stored":true}' ;;
  push)     b=$(jq -r .branch "$RUN/task.json"); git -C "$(wt)" push -u origin "$b"
            # dépôts liés: ceux où la branche a des commits à elle, ou déjà sur origin (un dépôt pas touché par la tâche ne
            # reçoit pas de branche vide); une copie détachée (testeur) n'a rien à pousser
            lp=()
            while IFS=$'\t' read -r L LW; do
              [[ -n "$L" && "$LW" == "$WORK/.wt/.links/"* && -d "$LW" ]] || continue
              git -C "$LW" symbolic-ref -q HEAD >/dev/null || continue
              if git -C "$LW" show-ref --verify --quiet "refs/remotes/origin/$b" || [[ -n "$(git -C "$LW" rev-list -n 1 HEAD --not --remotes=origin --)" ]]; then
                git -C "$LW" push -u origin "$b"; lp+=("$L")
              fi
            done < <(cat "$RUN/links" 2>/dev/null || true)
            if (( ${#lp[@]} )); then printf '%s\n' "${lp[@]}" | jq -R -s -c '{pushed:true, links:(split("\n")|map(select(length>0)))}'; else echo '{"pushed":true}'; fi ;;
  commit)   # commit demandé depuis le hub (bouton « Commit » d'une tâche): message sur stdin, tout l'espace de travail
            w="$(wt)"; [[ -n "$w" && -d "$w" ]] || { echo "espace de travail absent" >&2; exit 3; }
            git_ident "$w"
            # fusion, rebase ou cherry-pick laissé en plan: « add -A » marquerait les conflits comme réglés et le commit
            # garderait les marqueurs <<<<<<< dans les fichiers
            # les fichiers d'état de git, pas « rev-parse MERGE_HEAD »: une branche nommée MERGE_HEAD répondrait à sa place
            unsettled() { (cd "$1" && { [[ -n "$(git ls-files -u)" ]] || [[ -f "$(git rev-parse --git-path MERGE_HEAD)" ]] || [[ -f "$(git rev-parse --git-path CHERRY_PICK_HEAD)" ]] \
                || [[ -f "$(git rev-parse --git-path REVERT_HEAD)" ]] || [[ -d "$(git rev-parse --git-path rebase-merge)" || -d "$(git rev-parse --git-path rebase-apply)" ]]; }) >/dev/null 2>&1; }
            if unsettled "$w"; then echo "fusion ou rebase en cours dans cet espace (conflits à régler) : rien n'est commité" >&2; exit 3; fi
            git -C "$w" symbolic-ref -q HEAD >/dev/null || { echo "copie détachée (testeur) : rien à commiter ici" >&2; exit 3; }
            # dépôts liés de l'espace (pas une copie détachée): tous vérifiés AVANT le moindre commit
            ln=(); lw=()
            while IFS=$'\t' read -r L LW; do
              [[ -n "$L" && "$LW" == "$WORK/.wt/.links/"* && -d "$LW" ]] || continue
              git -C "$LW" symbolic-ref -q HEAD >/dev/null || continue
              if unsettled "$LW"; then echo "fusion ou rebase en cours dans le dépôt lié $L (conflits à régler) : rien n'est commité" >&2; exit 3; fi
              ln+=("$L"); lw+=("$LW")
            done < <(cat "$RUN/links" 2>/dev/null || true)
            # le hub envoie 2000 caractères au plus (jusqu'à 4 octets chacun): jamais coupé, ni au milieu d'un caractère
            msg=$(head -c 8000 | tr -d '\000'); [[ -n "${msg//[[:space:]]/}" ]] || { echo "message vide" >&2; exit 64; }
            git -C "$w" add -A
            sha=''; if ! git -C "$w" diff --cached --quiet; then git -C "$w" commit -q -m "$msg"; sha=$(git -C "$w" rev-parse --short HEAD); fi
            if (( ${#ln[@]} == 0 )); then                  # sans dépôt lié: la réponse de toujours
              if [[ -z "$sha" ]]; then echo '{"committed":false,"reason":"rien à enregistrer"}'; else printf '{"committed":true,"sha":"%s"}\n' "$sha"; fi
              exit 0
            fi
            repos=$(jq -nc --arg r "$(jq -r .repo "$RUN/task.json")" --arg s "$sha" '[{repo:$r, committed:($s != ""), sha:(if $s == "" then null else $s end)}]')
            for i in "${!ln[@]}"; do
              git -C "${lw[$i]}" add -A; s2=''
              if ! git -C "${lw[$i]}" diff --cached --quiet; then git -C "${lw[$i]}" commit -q -m "$msg"; s2=$(git -C "${lw[$i]}" rev-parse --short HEAD); fi
              repos=$(jq -c --arg r "${ln[$i]}" --arg s "$s2" '. + [{repo:$r, committed:($s != ""), sha:(if $s == "" then null else $s end)}]' <<<"$repos")
            done
            jq -c '{committed:(map(.committed)|any), sha:(map(select(.committed))|.[0].sha), repos:.} + (if map(.committed)|any then {} else {reason:"rien à enregistrer"} end)' <<<"$repos" ;;
  preview-http)                                          # relais HTTP vers l'aperçu de relecture (127.0.0.1 de cette machine seulement)
            [[ "$(jq -r '.script // empty' "$RUN/task.json")" == preview ]] || { echo "pas un aperçu" >&2; exit 3; }
            f="$(wt)/.hub/preview.json"; [[ -f "$f" ]] || { echo "aperçu pas encore prêt" >&2; exit 3; }
            port=$(jq -r '.port // empty' "$f"); [[ "$port" =~ ^[1-9][0-9]{1,4}$ ]] || { echo "port invalide" >&2; exit 3; }
            exec "$HUB/bin/http-relay.sh" "http://127.0.0.1:$port" ;;   # même format que le relais de la VM Docker
  cleanup)  [[ -z "$(jq -r '.wt_of // empty' "$RUN/task.json")" ]] || { echo '{"cleanup":"not-owner"}'; exit 0; }
            repo=$(jq -r .repo "$RUN/task.json")
            while IFS=$'\t' read -r L LW; do
              [[ "$L" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$LW" == "$WORK/.wt/.links/$id/$L" ]] || continue
              if [[ -d "$LW" ]]; then git -C "$WORK/$L" worktree remove --force "$LW" 2>/dev/null || true; fi
            done < <(cat "$RUN/links" 2>/dev/null || true)
            rmdir "$WORK/.wt/.links/$id" 2>/dev/null || true
            git -C "$WORK/$repo" worktree remove --force "$(wt)"; echo '{"cleaned":true}' ;;
esac
