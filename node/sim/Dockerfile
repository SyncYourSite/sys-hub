# Faux services externes du mode debug (e-mails, WhatsApp, fichiers S3, vérification d'identité Didit): voir server.mjs.
# Construite sur la VM Docker avec l'application testée (node/scripts/preview.sh), sans aucune dépendance.
FROM node:22-alpine
COPY server.mjs /opt/sim/server.mjs
USER node
EXPOSE 8026 8027 1025
CMD ["node", "/opt/sim/server.mjs"]
