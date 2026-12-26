# Application PHP ou Laravel sans Dockerfile utilisable: l'image que le hub construit pour elle (node/laravel.sh). PHP officiel,
# extensions demandées par le projet, Composer (empreinte vérifiée) et Node pour les fichiers du front (Vite). Copié dans
# .hub/ du projet; les dépendances sont installées avant la copie du code: une ligne changée ne réinstalle pas tout.
ARG PHP=8.4
FROM node:22-bookworm-slim AS node
FROM mlocati/php-extension-installer:2 AS ext
FROM php:${PHP}-cli
ARG EXTS=""
COPY --from=ext /usr/bin/install-php-extensions /usr/local/bin/
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends unzip git && rm -rf /var/lib/apt/lists/* && if [ -n "$EXTS" ]; then install-php-extensions $EXTS; fi
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN cd /usr/local/bin && ln -s ../lib/node_modules/npm/bin/npm-cli.js npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js npx && ln -s ../lib/node_modules/corepack/dist/corepack.js corepack \
  && printf 'memory_limit=1G\nupload_max_filesize=64M\npost_max_size=64M\nvariables_order=EGPCS\n' >/usr/local/etc/php/conf.d/zz-hub.ini
ADD --checksum=sha256:%COMPOSER_SHA% https://getcomposer.org/download/%COMPOSER_V%/composer.phar /usr/local/bin/composer
RUN chmod 755 /usr/local/bin/composer
COPY <<'SH' /usr/local/bin/hub-deps
#!/bin/sh
# php | php-end | js | js-end: dépendances d'abord (sans le code), puis ce qui en a besoin
C="composer install --no-interaction --no-progress --prefer-dist"
if [ -f pnpm-lock.yaml ] && [ ! -f package-lock.json ]; then pm=pnpm; elif [ -f yarn.lock ] && [ ! -f package-lock.json ]; then pm=yarn; else pm=npm; fi
js() {
  case $pm in
    pnpm) corepack enable && pnpm install --frozen-lockfile --ignore-scripts || pnpm install --ignore-scripts ;;
    yarn) corepack enable && YARN_ENABLE_SCRIPTS=false yarn install --ignore-scripts || YARN_ENABLE_SCRIPTS=false yarn install ;;
    npm) { [ -f package-lock.json ] && npm ci --ignore-scripts --no-audit --no-fund; } || npm install --ignore-scripts --no-audit --no-fund ;;
  esac
}
case "$1" in
  php) [ ! -f composer.json ] || $C --no-scripts --no-autoloader || $C --no-scripts --no-autoloader --ignore-platform-reqs || echo "dépendances PHP : nouvel essai avec le code" ;;
  php-end) [ ! -f composer.json ] || $C || $C --ignore-platform-reqs ;;
  js) [ ! -f package.json ] || js || echo "dépendances du front : nouvel essai avec le code" ;;
  js-end)
    [ -f package.json ] || exit 0; [ -d node_modules ] || js || exit 1
    npm rebuild >/dev/null 2>&1 || true; npm run postinstall --if-present || true; npm run build --if-present ;;
esac
SH
RUN chmod 755 /usr/local/bin/hub-deps
ENV COMPOSER_ALLOW_SUPERUSER=1 COMPOSER_CACHE_DIR=/cache/composer npm_config_cache=/cache/npm npm_config_update_notifier=false COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY composer.jso[n] composer.loc[k] index.ph[p] ./
RUN --mount=type=cache,id=syshub-composer,target=/cache/composer hub-deps php
COPY composer.jso[n] index.ph[p] package.jso[n] package-lock.jso[n] pnpm-lock.yam[l] pnpm-workspace.yam[l] yarn.loc[k] .npmr[c] ./
RUN --mount=type=cache,id=syshub-npm,target=/cache/npm hub-deps js
COPY . .
RUN if [ ! -f .env ]; then if [ -f .env.example ]; then cp .env.example .env; elif [ -f artisan ]; then touch .env; fi; fi; if [ -f artisan ]; then mkdir -p storage/logs storage/framework/cache/data storage/framework/sessions storage/framework/views bootstrap/cache; fi
RUN --mount=type=cache,id=syshub-composer,target=/cache/composer hub-deps php-end
RUN --mount=type=cache,id=syshub-npm,target=/cache/npm hub-deps js-end
EXPOSE 8080
