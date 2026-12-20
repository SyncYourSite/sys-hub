#!/usr/bin/env bash
# Crée la VM OrbStack « syshub-docker » (Ubuntu 24.04, systemd, vrai sshd) : la VM Docker partagée des agents.
# Usage: create-docker-vm.sh [nom de la VM, défaut syshub-docker] — ex. syshub-host pour un serveur d'hébergement.
# Comme syshub-qa : seulement sshd et un compte admin. L'assistant du hub installe le reste (utilisateur agent, clé
# restreinte, Docker Engine + compose, minuteur du nettoyeur). Ajoute-la dans le hub avec la capacité « docker » seule.
set -euo pipefail
LAB="$(cd "$(dirname "$0")/.." && pwd)"
VM="${1:-syshub-docker}"
[[ "$VM" =~ ^syshub-[a-z0-9-]{1,40}$ ]] || { echo "nom de VM invalide: $VM (attendu syshub-…)" >&2; exit 2; }
PUB="$LAB/.state/keys/admin.pub"
[[ -f "$PUB" ]] || { echo "clé admin absente: lance d'abord lab/up.sh" >&2; exit 1; }
orb list 2>/dev/null | awk '{print $1}' | grep -qx "$VM" || orb create ubuntu:noble "$VM"
orb start "$VM" >/dev/null 2>&1 || true
orb -m "$VM" -u root bash -s "$(cat "$PUB")" <<'IN'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends openssh-server sudo curl ca-certificates >/dev/null
id labadmin >/dev/null 2>&1 || useradd -m -s /bin/bash labadmin
echo 'labadmin ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/labadmin && chmod 440 /etc/sudoers.d/labadmin
install -d -m 700 -o labadmin -g labadmin /home/labadmin/.ssh
printf '%s\n' "$1" > /home/labadmin/.ssh/authorized_keys
chown labadmin:labadmin /home/labadmin/.ssh/authorized_keys && chmod 600 /home/labadmin/.ssh/authorized_keys
systemctl enable --now ssh >/dev/null 2>&1 || systemctl enable --now ssh.socket
echo "empreinte ed25519 de la VM: $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub)"
IN
echo "VM $VM prête: ajoute-la dans le hub (Machines → Ajouter) : hôte $VM.orb.local, admin labadmin, capacité docker"
