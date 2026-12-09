# Serveur Git SSH qui joue le rôle de GitHub dans le lab (aucun compte réel touché).
# « Ajouter une deploy key » = docker exec syshub-git add-key "<clé publique>".
FROM alpine:3.22
RUN apk add --no-cache openssh-server git bash \
 && adduser -D -h /srv/git -s /usr/bin/git-shell git \
 && sed -i 's/^git:!/git:*/' /etc/shadow \
 && echo /usr/bin/git-shell >> /etc/shells \
 && ssh-keygen -A \
 && printf '%s\n' 'PasswordAuthentication no' 'PermitRootLogin no' 'AllowUsers git' >> /etc/ssh/sshd_config
COPY add-key new-repo entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/add-key /usr/local/bin/new-repo /usr/local/bin/entrypoint.sh
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
