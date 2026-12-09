#!/bin/bash
set -euo pipefail
install -d -m 700 -o git -g git /srv/git/.ssh
touch /srv/git/.ssh/authorized_keys
chown git:git /srv/git /srv/git/.ssh/authorized_keys && chmod 600 /srv/git/.ssh/authorized_keys
exec /usr/sbin/sshd -D -e
