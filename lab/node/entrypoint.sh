#!/bin/bash
# Installe la clé publique d'admin du lab (montée en lecture seule) puis lance sshd au premier plan.
set -euo pipefail
install -d -m 700 -o labadmin -g labadmin /home/labadmin/.ssh
install -m 600 -o labadmin -g labadmin /lab/admin.pub /home/labadmin/.ssh/authorized_keys
echo "empreinte ed25519 de cette machine: $(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub)"
exec /usr/sbin/sshd -D -e
