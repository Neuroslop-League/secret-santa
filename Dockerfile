# Secret Santa — production image.
#
# The app needs Node.js >= 24 for the built-in node:sqlite module.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATABASE_PATH=/data/santa.sqlite \
    BOT_POLLING=true

COPY package.json ./
COPY server ./server
COPY public ./public
# Deployment helpers stay available for ad-hoc snapshots inside the container:
#   docker compose exec santa node /app/scripts/db-snapshot.mjs /data/a.sqlite /data/b.sqlite
COPY scripts ./scripts

RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000

# Docker's health check uses the same endpoint as systemd/nginx.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.mjs"]
