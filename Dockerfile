# syntax=docker/dockerfile:1

ARG NODE_VERSION=24

# Prisma needs OpenSSL present to pick the right query/schema engine for the platform
FROM node:${NODE_VERSION}-bookworm-slim AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# ---- deps: production node_modules (postinstall generates the Prisma client) ----
FROM base AS deps
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --omit=dev && npm cache clean --force

# ---- build: full install + compile TypeScript ----
FROM base AS build
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci
COPY . .
RUN npm run build

# ---- runtime ----
FROM base AS runtime
# The commit this image is built from (CI passes it); /live reports it so a deploy can be followed
ARG GIT_SHA=unknown
ENV NODE_ENV=production \
    PORT=8080 \
    GIT_SHA=${GIT_SHA}
# A font for words written on a video with ffmpeg ("AK Khushboo likh do"); without one that change
# goes to the edit model instead (see canDrawText in src/videos/video-frames.ts)
RUN apt-get update \
  && apt-get install -y --no-install-recommends fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
# package.json carries "type": "module"; prisma files are used by `prisma migrate deploy`
COPY --chown=node:node package.json prisma.config.ts ./
COPY --chown=node:node prisma ./prisma

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=3s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
