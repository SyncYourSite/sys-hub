#!/usr/bin/env bash
# Applique sur CE nœud la config MCP validée par le hub. Appelé uniquement par entry.sh (mcp-apply | mcp-status).
#
# Sécurité: le hub propose, le nœud dispose. Rien n'est installé qui ne figure dans ~/hub/mcp.allow (maintenu sur la
# machine, jamais par le hub). Sans ce fichier, seul le serveur intégré « brains » (lecture seule) est autorisé.
# Les secrets ne voyagent jamais: la config ne contient que des références ${NOM}, résolues avec ~/hub/mcp.env
# (fichier local, chmod 600, rempli à la main sur la machine).
set -Eeuo pipefail
HUB="${HUB_HOME:-$HOME/hub}"; BRAINS="${BRAINS_HOME:-$HOME/brains}"
DIR="$HUB/mcp-state"; ALLOW="$HUB/mcp.allow"; ENVF="$HUB/mcp.env"
mkdir -p "$DIR"

# mcp.allow — une règle par ligne, '#' pour commenter:
#   brains preset                      le serveur intégré (lecture seule des Brains)
#   <nom> cmd <commande>               serveur stdio dont la commande est exactement <commande> (ex. npx)
#   <nom> host <hôte>                  serveur distant (http/sse) sur cet hôte (https obligatoire hors localhost)
allowed() {  # allowed <nom> <cmd|host|preset> <valeur>
  local n="$1" k="$2" v="${3:-}"
  if [[ "$n" == brains && "$k" == preset ]]; then return 0; fi
  [[ -f "$ALLOW" ]] || return 1
  awk -v n="$n" -v k="$k" -v v="$v" '$1==n && $2==k && $3==v && NF==3 {f=1} END{exit !f}' "$ALLOW"
}

env_missing() {  # noms de variables référencées mais absentes de mcp.env (jamais les valeurs)
  local f="$1" miss=() n
  while IFS= read -r n; do
    [[ -n "$n" ]] || continue
    if [[ ! -f "$ENVF" ]] || ! grep -qE "^(export[[:space:]]+)?$n=.+" "$ENVF"; then miss+=("$n"); fi
  done < <(jq -r '[.mcpServers[] | ((.env // {}) | to_entries[].value), ((.headers // {}) | to_entries[].value), (.url // "")]
                  | .[] | strings | scan("\\$\\{([A-Za-z_][A-Za-z0-9_]*)") | .[0]' "$f" 2>/dev/null | sort -u)
  if ((${#miss[@]})); then printf '%s\n' "${miss[@]}" | jq -R . | jq -sc .; else echo '[]'; fi
}

status() {
  if [[ -f "$DIR/state.json" ]]; then
    jq -c --argjson miss "$(env_missing "$DIR/config.json")" '. + {env_missing:$miss}' "$DIR/state.json"
  else echo '{"hash":null,"servers":{},"env_missing":[]}'; fi
}

apply() {
  local body; body=$(cat)
  # exactement une valeur JSON: un objet avec hash et servers. -n + inputs: une charge vide (ou blanche) est refusée par tout
  # jq. Avec « jq -e » seul, jq 1.6 (Debian 12, Ubuntu 22.04, image du hub) sort avec 0 quand il ne lit aucune valeur: la
  # config de la machine était alors remplacée par une config vide
  jq -en '[inputs] | length == 1 and (.[0] | .hash and (.servers | type == "object"))' <<<"$body" >/dev/null 2>&1 || { echo '{"error":"charge invalide"}'; exit 65; }
  local node_bin; node_bin=$(command -v node || true)
  local cfg='{"mcpServers":{}}' st='{}' name
  while IFS= read -r name; do
    [[ "$name" =~ ^[a-z][a-z0-9_-]{0,31}$ && "$name" != *__* ]] || { st=$(jq -c --arg n "${name:0:40}" '.[$n]="refused: nom invalide"' <<<"$st"); continue; }
    local s; s=$(jq -c --arg n "$name" '.servers[$n]' <<<"$body")
    local preset type cmd url
    preset=$(jq -r '.preset // empty' <<<"$s"); type=$(jq -r '.type // "stdio"' <<<"$s")
    cmd=$(jq -r '.command // empty' <<<"$s"); url=$(jq -r '.url // empty' <<<"$s")
    if [[ -n "$preset" ]]; then
      if [[ "$preset" != brains ]]; then st=$(jq -c --arg n "$name" '.[$n]="refused: preset inconnu"' <<<"$st"); continue; fi
      if [[ -z "$node_bin" ]]; then st=$(jq -c --arg n "$name" '.[$n]="blocked: node introuvable sur cette machine"' <<<"$st"); continue; fi
      [[ -f "$HUB/mcp/brains-server.mjs" ]] || { st=$(jq -c --arg n "$name" '.[$n]="blocked: brains-server.mjs absent (réinstaller les scripts)"' <<<"$st"); continue; }
      cfg=$(jq -c --arg n "$name" --arg node "$node_bin" --arg srv "$HUB/mcp/brains-server.mjs" --arg br "$BRAINS" \
        '.mcpServers[$n]={command:$node,args:[$srv],env:{BRAINS_HOME:$br}}' <<<"$cfg")
    elif [[ "$type" == stdio ]]; then
      [[ -n "$cmd" ]] || { st=$(jq -c --arg n "$name" '.[$n]="refused: commande manquante"' <<<"$st"); continue; }
      if ! allowed "$name" cmd "$cmd"; then st=$(jq -c --arg n "$name" --arg c "$cmd" '.[$n]="blocked: commande \($c) absente de mcp.allow"' <<<"$st"); continue; fi
      cfg=$(jq -c --arg n "$name" --argjson s "$s" '.mcpServers[$n]=({command:$s.command,args:($s.args//[])} + (if ($s.env//{})|length>0 then {env:$s.env} else {} end))' <<<"$cfg")
    elif [[ "$type" == http || "$type" == sse ]]; then
      local host; host=$(sed -E 's#^https?://([^/:]+).*#\1#' <<<"$url")
      if [[ ! "$url" =~ ^https:// && ! "$host" =~ ^(localhost|127\.0\.0\.1)$ ]]; then st=$(jq -c --arg n "$name" '.[$n]="refused: https obligatoire"' <<<"$st"); continue; fi
      if ! allowed "$name" host "$host"; then st=$(jq -c --arg n "$name" --arg h "$host" '.[$n]="blocked: hôte \($h) absent de mcp.allow"' <<<"$st"); continue; fi
      cfg=$(jq -c --arg n "$name" --argjson s "$s" '.mcpServers[$n]=({type:$s.type,url:$s.url} + (if ($s.headers//{})|length>0 then {headers:$s.headers} else {} end))' <<<"$cfg")
    else
      st=$(jq -c --arg n "$name" '.[$n]="refused: type inconnu"' <<<"$st"); continue
    fi
    st=$(jq -c --arg n "$name" '.[$n]="ok"' <<<"$st")
  done < <(jq -r '.servers | keys[]' <<<"$body")
  # écriture atomique: config effective puis état (le run lit config.json, jamais un fichier à moitié écrit)
  printf '%s\n' "$cfg" >"$DIR/config.json.tmp" && mv "$DIR/config.json.tmp" "$DIR/config.json"
  jq -nc --arg h "$(jq -r .hash <<<"$body")" --argjson s "$st" --arg at "$(date -u +%FT%TZ)" '{hash:$h,applied_at:$at,servers:$s}' >"$DIR/state.json.tmp"
  mv "$DIR/state.json.tmp" "$DIR/state.json"
  chmod 600 "$DIR/config.json" "$DIR/state.json" 2>/dev/null || true
  status
}

case "${1:-}" in apply) apply ;; status) status ;; *) echo "usage: mcp-apply.sh apply|status" >&2; exit 64 ;; esac
