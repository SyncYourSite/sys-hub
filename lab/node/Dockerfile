# Machine « fraîche » pour tester l'assistant d'installation du hub en conditions réelles.
# Volontairement ABSENTS: git, jq, claude, l'utilisateur agent. C'est l'assistant (setup) qui doit les installer.
# Présents: sshd, sudo sans mot de passe pour l'admin, curl, et node (prérequis documenté du serveur MCP « brains »).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server sudo curl ca-certificates nodejs procps less \
 && mkdir -p /run/sshd \
 && useradd -m -s /bin/bash labadmin \
 && echo 'labadmin ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/labadmin && chmod 440 /etc/sudoers.d/labadmin \
 && ssh-keygen -A
# Les listes apt sont gardées exprès: un vrai serveur les a, et l'assistant fait « apt-get install » sans « update ».
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 22
ENTRYPOINT ["/entrypoint.sh"]
