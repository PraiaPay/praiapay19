# ==============================================================================
# PRAIAPAY — Dockerfile de Produção (Multi-stage, Node 22, Cloud Run Ready)
# ==============================================================================
# - Compila frontend (dist/) e backend TypeScript (dist-server/) no estágio builder.
# - Instala apenas dependências de produção (`npm ci --omit=dev`) na imagem final.
# - Não inclui arquivos .env, bancos SQLite (.data/), backups (.bak*), testes ou .zip.
# - Executa como usuário não-root (`node`) com suporte a porta dinâmica (PORT).
# ==============================================================================

FROM node:22-slim AS builder

WORKDIR /app

# Instala dependências completas para compilação do frontend e backend TypeScript
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copia apenas os arquivos necessários ao build público/servidor
COPY tsconfig.json vite.config.ts index.html server.ts ./
COPY public ./public
COPY src ./src
COPY scripts ./scripts

# Remove backups ou arquivos compactados caso tenham escapado do contexto antes do build
RUN find /app/src /app/public -type f \( -name "*.bak*" -o -name "*.zip" \) -delete \
  && npm run build \
  && test -f /app/dist/index.html \
  && test -f /app/dist-server/server.js \
  && test -f /app/dist-server/db/runMigrations.js \
  && test ! -e /app/dist/praiapay.zip

# ==============================================================================
# Estágio Final de Produção (Enxuto, somente runtime + dist + dist-server)
# ==============================================================================
FROM node:22-slim AS production

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    TZ=America/Sao_Paulo

# Instala exclusivamente dependências de runtime (sem devDependencies como tsx/esbuild)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
  && npm cache clean --force

# Copia apenas artefatos compilados e wrapper controlado de migrações
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dist-server ./dist-server
COPY --from=builder /app/scripts/run-migrations.mjs ./scripts/run-migrations.mjs

RUN chown -R node:node /app

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist-server/server.js"]
