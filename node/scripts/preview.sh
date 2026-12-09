#!/usr/bin/env bash
# Aperçu pour la relecture humaine: démarre l'application de la branche avec ses données de démo, sur un port LOCAL de la
# machine (127.0.0.1 seulement). Le hub la relaie vers le navigateur de l'humain (commande preview-http, par la clé restreinte:
# aucun port n'est ouvert sur le réseau, aucun forwarding SSH).
# Ce que le projet décide (dans cet ordre):
#   1. package.json « scripts.demo »  → npm run demo   (charge les données de démo, écoute sur $PORT et $HOST)
#   2. package.json « scripts.start » → npm start
#   3. sinon: site statique servi depuis la racine du dépôt
# Tourne tant que l'application tourne; le hub l'arrête (SIGINT) quand la relecture est décidée.
set -uo pipefail
mkdir -p .hub; rm -f .hub/preview.json
say() { jq -nc --arg t "$1" '{type:"assistant",message:{content:[{type:"text",text:$t}]}}'; }
fail() { jq -nc --arg t "$1" '{type:"result",subtype:"error",is_error:true,result:$t}'; exit 1; }
command -v curl >/dev/null || fail "curl manque sur cette machine (nécessaire à l'aperçu)"
port=""
for p in $(seq 4100 4199); do (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null || { port=$p; break; }; done
[[ -n "$port" ]] || fail "aucun port libre entre 4100 et 4199"
export PORT="$port" HOST=127.0.0.1 HUB_PREVIEW=1
how=""; pkg=""
if [[ -f package.json ]] && jq -e '.scripts.demo' package.json >/dev/null 2>&1; then pkg=demo
elif [[ -f package.json ]] && jq -e '.scripts.start' package.json >/dev/null 2>&1; then pkg=start; fi
if [[ -n "$pkg" && ! -d node_modules ]] && jq -e '((.dependencies // {}) + (.devDependencies // {})) | length > 0' package.json >/dev/null 2>&1; then
  if command -v npm >/dev/null; then
    say "Installation des dépendances (npm install)…"
    npm install --no-audit --no-fund >.hub/preview-install.log 2>&1 || say "npm install a échoué (voir .hub/preview-install.log)"
  else say "Attention: le projet a des dépendances mais npm manque sur cette machine (installe le paquet npm)."; fi
fi
if [[ -n "$pkg" ]]; then
  if command -v npm >/dev/null; then how="npm run $pkg"; cmd=(npm run "$pkg")
  else                                                    # sans npm (paquet nodejs d'Ubuntu): même commande que npm run, lancée par sh
    how="script $pkg du package.json, sans npm"; export PATH="$PWD/node_modules/.bin:$PATH"
    cmd=(sh -c "$(jq -r --arg s "$pkg" '.scripts[$s]' package.json)")
  fi
elif command -v node >/dev/null; then
  how="site statique"
  cmd=(node -e '
const http = require("http"), fs = require("fs"), path = require("path"); const root = process.cwd();
const T = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".webp": "image/webp" };
http.createServer((q, s) => {
  let u; try { u = decodeURIComponent(q.url.split("?")[0]); } catch { s.writeHead(400); return s.end(); }
  if (/(^|\/)\.(git|hub)(\/|$)/.test(u)) { s.writeHead(404); return s.end("introuvable"); }
  let f = path.join(root, path.normalize(u)); if (!f.startsWith(root)) { s.writeHead(403); return s.end(); }
  try { if (fs.statSync(f).isDirectory()) f = path.join(f, "index.html"); const b = fs.readFileSync(f); s.writeHead(200, { "content-type": T[path.extname(f)] || "application/octet-stream" }); s.end(b); }
  catch { s.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); s.end("introuvable"); }
}).listen(+process.env.PORT, "127.0.0.1");')
elif command -v python3 >/dev/null; then
  how="site statique"; cmd=(python3 -m http.server "$PORT" --bind 127.0.0.1)
else
  fail "ni package.json (scripts demo/start), ni node, ni python3 pour servir le site"
fi
say "Démarrage de l'aperçu ($how) sur le port ${PORT}…"
"${cmd[@]}" >.hub/preview.log 2>&1 &
child=$!
trap 'kill -INT "$child" 2>/dev/null; wait "$child" 2>/dev/null; jq -nc "{type:\"result\",subtype:\"success\",is_error:false,result:\"aperçu arrêté\"}"; exit 0' INT TERM
ready=""
for _ in $(seq 1 180); do
  if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$PORT/"; then ready=1; break; fi
  kill -0 "$child" 2>/dev/null || break
  sleep 1
done
[[ -n "$ready" ]] || fail "l'application n'a pas démarré: $(tail -n 5 .hub/preview.log 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
jq -nc --argjson port "$PORT" --arg how "$how" '{port:$port,how:$how,ready:true}' >.hub/preview.json
say "Application prête ($how). Le hub la relaie vers ton navigateur."
wait "$child"; code=$?
fail "l'application s'est arrêtée (code $code): $(tail -n 5 .hub/preview.log 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
