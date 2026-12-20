#!/usr/bin/env bash
# Crée la VM OrbStack « syshub-qa » (Ubuntu 24.04, systemd, vrai sshd sur le port 22) pour servir de machine QA.
# Usage: create-qa-vm.sh [nom de la VM, défaut syshub-qa] — ex. syshub-dev-2 pour un 2e serveur de dev.
# Comme node-dev: pas de git/jq/claude/utilisateur agent; l'assistant du hub les installe.
set -euo pipefail
LAB="$(cd "$(dirname "$0")/.." && pwd)"
VM="${1:-syshub-qa}"
[[ "$VM" =~ ^syshub-[a-z0-9-]{1,40}$ ]] || { echo "nom de VM invalide: $VM (attendu syshub-…)" >&2; exit 2; }
PUB="$LAB/.state/keys/admin.pub"
[[ -f "$PUB" ]] || { echo "clé admin absente: lance d'abord lab/up.sh" >&2; exit 1; }
orb list 2>/dev/null | awk '{print $1}' | grep -qx "$VM" || orb create ubuntu:noble "$VM"
orb start "$VM" >/dev/null 2>&1 || true
orb -m "$VM" -u root bash -s "$(cat "$PUB")" <<'EOF'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends openssh-server sudo curl ca-certificates nodejs >/dev/null
# git est souvent préinstallé dans les images OrbStack: on le retire pour que l'assistant fasse vraiment son travail
apt-get remove -y -qq git jq >/dev/null 2>&1 || true
id labadmin >/dev/null 2>&1 || useradd -m -s /bin/bash labadmin
echo 'labadmin ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/labadmin && chmod 440 /etc/sudoers.d/labadmin
install -d -m 700 -o labadmin -g labadmin /home/labadmin/.ssh
printf '%s\n' "$1" > /home/labadmin/.ssh/authorized_keys
chown labadmin:labadmin /home/labadmin/.ssh/authorized_keys && chmod 600 /home/labadmin/.ssh/authorized_keys
systemctl enable --now ssh >/dev/null 2>&1 || systemctl enable --now ssh.socket
echo "empreinte ed25519 de la VM: $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub)"
EOF
echo "VM $VM prête: ssh labadmin@$VM.orb.local"
