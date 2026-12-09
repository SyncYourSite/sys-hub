#!/usr/bin/env bash
# Scan de secrets minimal (exemple). Écrit .hub/verdict.json depuis le résultat des scanners, pas d'un avis d'agent.
# Si gitleaks est installé il est utilisé, sinon un grep de motifs courants. Brancher semgrep ici ensuite.
set -uo pipefail
mkdir -p .hub
findings='[]'
if command -v gitleaks >/dev/null 2>&1; then
  if ! gitleaks detect --no-banner --redact --source . >.hub/gitleaks.txt 2>&1; then
    findings=$(jq -c -n --rawfile t .hub/gitleaks.txt '[{"tool":"gitleaks","detail":($t|.[0:2000])}]')
  fi
else
  hits=$(grep -rIlE 'sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----' \
    --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.hub . 2>/dev/null || true)
  if [[ -n "$hits" ]]; then
    findings=$(printf '%s\n' "$hits" | jq -R -s -c 'split("\n")|map(select(length>0))|map({"tool":"grep","file":.,"detail":"motif de secret"})')
  fi
fi
if [[ "$findings" == '[]' ]]; then v=pass; else v=fail; fi
jq -nc --arg v "$v" --argjson f "$findings" '{verdict:$v,findings:$f}' >.hub/verdict.json
jq -nc --arg r "scan: $v ($(printf %s "$findings" | jq length) trouvaille(s))" '{type:"result",subtype:"success",result:$r}'
exit 0
