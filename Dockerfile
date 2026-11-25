# Imagem para Easypanel (Node 22). O Prisma precisa de openssl.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# O postinstall roda "prisma generate": o schema precisa existir antes do npm ci
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

# Identificação do build (o CI passa o commit e a hora). Aparece em /api/health e no selo de versão da tela.
ARG GIT_SHA=unknown
ARG BUILD_TIME=
ENV APP_COMMIT=$GIT_SHA
ENV APP_BUILT_AT=$BUILD_TIME

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV TZ=America/Sao_Paulo
ENV PORT=3000
EXPOSE 3000

# Confere o banco alvo, aplica migrations (somente "deploy", com nova tentativa se o Postgres estiver sem
# conexões livres) e sobe o servidor. Node como PID 1 repassa SIGTERM para o encerramento limpo.
CMD ["node", "scripts/start-prod.mjs"]
