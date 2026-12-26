# Faux services externes du mode debug (e-mails, WhatsApp, fichiers S3, identité Didit, paiements Mollie, agendas Cal.com):
# voir server.mjs.
# Construite sur la VM Docker avec l'application testée (node/scripts/preview.sh), sans aucune dépendance.
FROM node:22-alpine
COPY server.mjs app.mjs mollie.mjs calcom.mjs /opt/sim/
USER node
EXPOSE 443 8026 8027 1025
CMD ["node", "/opt/sim/server.mjs"]
