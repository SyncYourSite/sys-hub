# Image du navigateur de test des agents (construite sur la VM Docker par docker-host.sh browser-image).
# Chromium de Debian + Playwright MCP (l'agent le lance par « docker exec hub-browser-mcp », relié au Chromium du conteneur
# par CDP; nom stable: le paquet a déjà renommé son programme, mcp-server-playwright → playwright-mcp)
# + la visionneuse du hub (viewer.mjs). Pas de serveur graphique: l'image vient de Chromium lui-même.
FROM node:22-bookworm-slim
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 CHROME_BIN=/usr/bin/chromium NODE_ENV=production
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g --no-fund --no-audit @playwright/mcp@latest && npm cache clean --force \
 && b="$(command -v playwright-mcp || command -v mcp-server-playwright)" && ln -s "$b" /usr/local/bin/hub-browser-mcp
COPY viewer.mjs pipe.mjs /opt/hub/
USER node
WORKDIR /home/node
CMD ["node", "/opt/hub/viewer.mjs"]
