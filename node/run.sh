#!/usr/bin/env bash
# Exécute et suit un run sur ce nœud. Appelé uniquement par entry.sh.
set -Eeuo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; WORK="${WORK_HOME:-$HOME/work}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
cmd="$1"; id="$2"; arg="${3:-}"; RUN="$HUB/runs/$id"

wt() { cat "$RUN/wt" 2>/dev/null || true; }
start_fail() { rm -rf "$RUN"; echo "{\"error\":\"$1\"}"; exit 65; }

status() {
  [[ -d "$RUN" ]] || { echo '{"state":"unknown"}'; return; }
  bytes=0; [[ -f "$RUN/stream.jsonl" ]] && bytes=$(wc -c <"$RUN/stream.jsonl" | tr -d ' ')
  eb=0; [[ -f "$RUN/stderr.log" ]] && eb=$(wc -c <"$RUN/stderr.log" | tr -d ' ')
  # vivant AVANT de lire exit_code: le wrapper écrit exit_code puis meurt; dans l'autre ordre, un run qui finit
  # entre les deux tests passerait pour « perdu »
  alive=0; [[ -f "$RUN/pid" ]] && kill -0 "$(cat "$RUN/pid")" 2>/dev/null && alive=1
  if [[ -f "$RUN/exit_code" ]]; then
    code=$(cat "$RUN/exit_code"); [[ "$code" =~ ^[0-9]+$ ]] || code=1
    st=$([[ "$code" == 0 ]] && echo done || echo failed)
    echo "{\"state\":\"$st\",\"exit_code\":$code,\"bytes\":$bytes,\"err_bytes\":$eb}"
  elif (( alive )); then
    echo "{\"state\":\"running\",\"bytes\":$bytes,\"err_bytes\":$eb}"
  else
    echo "{\"state\":\"lost\",\"bytes\":$bytes,\"err_bytes\":$eb}"
  fi
}

start() {
  if [[ -d "$RUN" ]]; then                                # idempotent
    if [[ -f "$RUN/pid" || -f "$RUN/exit_code" ]]; then status; return; fi
    rm -rf "$RUN"                                          # reste d'un start interrompu avant le lancement: on repart propre
  fi
  mkdir -p "$RUN"; trap 'rm -rf "$RUN"' ERR               # un start qui échoue ne laisse rien
  cat >"$RUN/task.json"
  kind=$(jq -r '.kind // "agent"' "$RUN/task.json")
  repo=$(jq -r .repo "$RUN/task.json"); branch=$(jq -r .branch "$RUN/task.json")
  base=$(jq -r '.base // "main"' "$RUN/task.json"); role=$(jq -r '.role // "none"' "$RUN/task.json")
  script=$(jq -r '.script // "none"' "$RUN/task.json")
  wt_of=$(jq -r '.wt_of // empty' "$RUN/task.json"); detach=$(jq -r '.detach // false' "$RUN/task.json")
  model=$(jq -r '.model // empty' "$RUN/task.json")
  mre='^[a-z0-9][]a-z0-9.[-]{0,63}$'                      # alias (sonnet) ou nom complet, suffixe [1m] permis
  [[ -z "$model" || "$model" =~ $mre ]] || start_fail "modele invalide"
  [[ "$repo" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$role" =~ ^[a-z0-9_-]+$ && "$script" =~ ^[a-z0-9_-]+$ ]] || start_fail "parametres invalides"
  [[ "$branch" =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ && "$branch" != *..* ]]     || start_fail "branche invalide"
  rolefile=""
  if [[ "$kind" == script ]]; then
    [[ -x "$HUB/scripts/$script.sh" ]] || start_fail "script inconnu"
  elif [[ "$kind" == agent ]]; then
    rolefile="$BRAINS/global/claude/roles/$role.md"
    [[ -f "$rolefile" ]] || start_fail "role inconnu"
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
  if [[ -n "$wt_of" ]]; then                              # reprise (réponse, boucle): même worktree
    [[ "$wt_of" =~ ^[A-Za-z0-9_-]{8,64}$ && -f "$HUB/runs/$wt_of/wt" ]] || start_fail "wt_of invalide"
    WT=$(cat "$HUB/runs/$wt_of/wt"); [[ -d "$WT" ]] || start_fail "worktree absent"
  else
    WT="$WORK/.wt/$id"
    git -C "$WORK/$repo" fetch origin --prune
    if git -C "$WORK/$repo" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
      if [[ "$detach" == true ]]; then git -C "$WORK/$repo" worktree add --detach "$WT" "origin/$branch"
      else git -C "$WORK/$repo" worktree add -B "$branch" "$WT" "origin/$branch"; fi
    else
      [[ "$detach" == true ]] && start_fail "branche absente (detach)"   # ne jamais tester la base à la place du code
      git -C "$WORK/$repo" worktree add -b "$branch" "$WT" "origin/$base"
    fi
  fi
  echo "$WT" >"$RUN/wt"
  mkdir -p "$WT/.hub"; rm -f "$WT/.hub/question.json"
  # verdict: effacé pour un nouveau passage (pas de résidu), gardé quand la session continue le même passage (après une
  # autorisation, une réponse, une discussion): sinon le verdict déjà écrit disparaît avant que le hub le lise
  [[ "$(jq -r '.continue // false' "$RUN/task.json")" == true ]] || rm -f "$WT/.hub/verdict.json"
  ex=$(git -C "$WT" rev-parse --git-path info/exclude)
  grep -qxF '.hub/' "$ex" 2>/dev/null || echo '.hub/' >>"$ex"
  jq -r '.prompt // ""' "$RUN/task.json" >"$RUN/prompt.txt"
  allowed=$(jq -r '(.allowedTools // []) | join(",")' "$RUN/task.json")
  resume=$(jq -r '.resume // empty' "$RUN/task.json")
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
  # Docker partagé (VM dédiée, accès donné depuis le hub): les conteneurs de l'agent tournent là-bas, au nom de son
  # workflow; le hub les fait supprimer quand plus aucun agent de ce workflow ne travaille.
  if [[ "$kind" == agent && -f "$HUB/docker/env" ]] && grep -qx 'DOCKER_HOST=ssh://syshub-docker' "$HUB/docker/env"; then
    owner=$(jq -r '.owner // empty' "$RUN/task.json"); [[ "$owner" =~ ^[pr]_[a-z0-9]{6,40}$ ]] || owner="$id"
    daddr=$(sed -n 's/^HUB_DOCKER_ADDR=\([A-Za-z0-9.-]\{1,253\}\)$/\1/p' "$HUB/docker/env" | head -1)
    export DOCKER_HOST=ssh://syshub-docker HUB_DOCKER_OWNER="$owner" COMPOSE_PROJECT_NAME="hub-$owner" HUB_DOCKER_ADDR="$daddr"
    cat >>"$rolefile" <<DOCK

## Docker (VM partagée)
\`docker\` et \`docker compose\` marchent ici, mais les conteneurs tournent sur une VM dédiée (${daddr:-la VM Docker}), pas sur cette machine.
- \`docker compose up -d\` : le nom du projet est déjà réglé (\$COMPOSE_PROJECT_NAME). Pour une 2e pile : \`-p "\$COMPOSE_PROJECT_NAME-<nom>"\`.
- \`docker run\` : ajoute toujours \`--label syshub.owner=\$HUB_DOCKER_OWNER\` (sinon le conteneur est supprimé comme orphelin).
- Le disque est celui de la VM : pas de dossier monté depuis cette machine (\`-v ./x:/y\`). Construis une image (\`build:\` dans compose envoie le dossier) ou utilise \`docker cp\`.
- Les ports publiés sont sur la VM : \`http://\$HUB_DOCKER_ADDR:<port>\`. Laisse Docker choisir le port côté VM (\`ports: ["80"]\`, puis \`docker compose port\`) pour ne pas gêner les autres agents.
- Quand plus aucun agent de ton workflow ne travaille, le hub arrête et supprime tes conteneurs : n'y garde rien d'important.
DOCK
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
  export WT RUN allowed resume rolefile kind script HUB mcp_cfg plugin adddirs model
  set -m                                                  # job control: groupe de processus propre, SIGINT non ignoré
  nohup bash -c '
    trap : INT                                            # le wrapper survit au SIGINT et écrit exit_code
    cd "$WT"
    if [[ "$kind" == script ]]; then
      [[ -f "$RUN/args" ]] && export HUB_ARGS="$RUN/args"
      "$HUB/scripts/$script.sh" >"$RUN/stream.jsonl" 2>"$RUN/stderr.log"
    else
      args=(-p "$(cat "$RUN/prompt.txt")" --output-format stream-json --verbose
            --allowedTools "$allowed" --permission-prompts none
            --append-system-prompt-file "$rolefile")
      [[ -n "$resume" ]] && args+=(--resume "$resume")
      [[ -n "$model" ]] && args+=(--model "$model")
      [[ -n "$mcp_cfg" ]] && args+=(--mcp-config "$mcp_cfg" --strict-mcp-config)
      [[ -n "$plugin" ]] && args+=(--plugin-dir "$plugin")
      while IFS= read -r d; do [[ -n "$d" ]] && args+=(--add-dir "$d"); done <<<"$adddirs"
      # secrets des serveurs MCP: fichier LOCAL a la machine (jamais envoye par le hub), charge seulement sil existe
      if [[ -n "$mcp_cfg" && -f "$HUB/mcp.env" ]]; then set -a; . "$HUB/mcp.env"; set +a; fi
      claude "${args[@]}" >"$RUN/stream.jsonl" 2>"$RUN/stderr.log"
    fi
    echo $? >"$RUN/exit_code.tmp" && mv -f "$RUN/exit_code.tmp" "$RUN/exit_code"   # atomique: jamais lu à moitié écrit
  ' >/dev/null 2>&1 </dev/null &
  echo $! >"$RUN/pid"; set +m; trap - ERR
  status
}

case "$cmd" in
  start)    start ;;
  status)   status ;;
  tail)     tail -c +"$((arg + 1))" "$RUN/stream.jsonl" ;;   # le hub ne consomme que les lignes complètes
  stderr)   [[ -f "$RUN/stderr.log" ]] && tail -c +"$((arg + 1))" "$RUN/stderr.log" | head -c 65536 || true ;;
  artifact) f="$(wt)/.hub/$arg"
            [[ -f "$f" ]] || { echo '{"missing":true}'; exit 3; }
            head -c 200000 "$f" ;;
  cancel)   pid=$(cat "$RUN/pid"); kill -INT -- "-$pid" 2>/dev/null || true
            for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
            kill -0 "$pid" 2>/dev/null && kill -TERM -- "-$pid" 2>/dev/null || true
            echo '{"cancelled":true}' ;;
  push)     b=$(jq -r .branch "$RUN/task.json"); git -C "$(wt)" push -u origin "$b"; echo '{"pushed":true}' ;;
  preview-http)                                          # relais HTTP vers l'aperçu de relecture (127.0.0.1 de cette machine seulement)
            [[ "$(jq -r '.script // empty' "$RUN/task.json")" == preview ]] || { echo "pas un aperçu" >&2; exit 3; }
            f="$(wt)/.hub/preview.json"; [[ -f "$f" ]] || { echo "aperçu pas encore prêt" >&2; exit 3; }
            port=$(jq -r '.port // empty' "$f"); [[ "$port" =~ ^[0-9]{2,5}$ ]] || { echo "port invalide" >&2; exit 3; }
            tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
            head -c 12000000 >"$tmp/req.json"
            method=$(jq -r '.method // "GET"' "$tmp/req.json"); path=$(jq -r '.path // "/"' "$tmp/req.json")
            [[ "$method" =~ ^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$ ]] || { echo "méthode refusée" >&2; exit 64; }
            [[ "$path" =~ ^/[^[:space:][:cntrl:]]*$ && "$path" != //* ]] || { echo "chemin refusé" >&2; exit 64; }
            H=()
            while IFS= read -r -d '' x; do H+=(-H "$x"); done < <(jq -j '.headers[]? | select(type == "array" and ((.[0] | tostring) | test("^[A-Za-z0-9-]{1,64}$")) and ((.[1] | tostring) | test("^[^\\r\\n]{0,8000}$"))) | "\(.[0]): \(.[1])\u0000"' "$tmp/req.json")
            args=(-sS --max-time 60 --max-filesize 40000000 -D "$tmp/h" -o "$tmp/b")
            if [[ "$method" == HEAD ]]; then args+=(-I); else args+=(-X "$method"); fi
            if [[ -n "$(jq -r '.body // empty' "$tmp/req.json")" ]]; then jq -r '.body' "$tmp/req.json" | base64 -d >"$tmp/in"; args+=(--data-binary "@$tmp/in"); fi
            curl "${args[@]}" ${H[@]+"${H[@]}"} "http://127.0.0.1:$port$path" || { echo "application injoignable" >&2; exit 7; }
            [[ -f "$tmp/b" ]] || : >"$tmp/b"
            cat "$tmp/h"; printf '\n--SYSHUB-BODY--\n'; base64 <"$tmp/b" ;;
  cleanup)  [[ -z "$(jq -r '.wt_of // empty' "$RUN/task.json")" ]] || { echo '{"cleanup":"not-owner"}'; exit 0; }
            repo=$(jq -r .repo "$RUN/task.json")
            git -C "$WORK/$repo" worktree remove --force "$(wt)"; echo '{"cleaned":true}' ;;
esac
