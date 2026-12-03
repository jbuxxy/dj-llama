# syntax=docker/dockerfile:1.7

# Global ARG -- must be before any FROM. Alpine default: fewer OS-package CVEs
# than slim. Override to the slim digest for the -debian variant.
ARG RUNTIME_IMAGE=oven/bun:1.4.3-alpine@sha256:629e17411f1f129dbec3af78d5af9c9f2a937435c80349437206c6b0b7422373

# Deps stage -- all deps (dev + prod) for the builder. Cache-mount accelerates rebuilds.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS deps
WORKDIR /app
COPY package.json bun.lock* ./
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile

# Build stage -- reuses deps, produces dist/.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG DJLLAMA_GIT_SHA=dev
ARG DJLLAMA_CHANNEL=local
ARG DJLLAMA_VERSION=""
ENV DJLLAMA_GIT_SHA=${DJLLAMA_GIT_SHA}
ENV DJLLAMA_CHANNEL=${DJLLAMA_CHANNEL}
ENV DJLLAMA_VERSION=${DJLLAMA_VERSION}
ENV NODE_ENV=production
RUN bun run build

# Deps-prod stage -- production-only deps, shared cache id.
FROM oven/bun:1.4.5@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18 AS deps-prod
WORKDIR /app
COPY package.json bun.lock* ./
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile --production

# Runtime stage -- defaults to alpine; override RUNTIME_IMAGE for the slim/debian variant.
# checkov:skip=CKV_DOCKER_7: Default and release override runtime images are version-and-digest pinned.
FROM ${RUNTIME_IMAGE}

# The backend bundle retains custom process.env reads, so preserve the build
# identity in the runtime image as well as the builder stage.
ARG DJLLAMA_GIT_SHA=dev
ARG DJLLAMA_CHANNEL=local
ARG DJLLAMA_VERSION=""
ENV DJLLAMA_GIT_SHA=${DJLLAMA_GIT_SHA}
ENV DJLLAMA_CHANNEL=${DJLLAMA_CHANNEL}
ENV DJLLAMA_VERSION=${DJLLAMA_VERSION}

LABEL org.opencontainers.image.source="https://github.com/jbuxxy/dj-llama"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.title="dj-llama"
LABEL org.opencontainers.image.description="Plex-native music discovery, requests, and playlist generation"
LABEL org.opencontainers.image.vendor="jbuxxy"

WORKDIR /app

# Non-root user (bun base image ships with bun:bun at UID/GID 1000)

COPY --from=deps-prod /app/package.json /app/bun.lock ./
COPY --from=deps-prod /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/drizzle ./drizzle
COPY deploy/docker/healthcheck.sh /app/healthcheck.sh
RUN test -s /app/dist/scripts/rotate-encryption-key.js && \
    test -s /app/dist/scripts/prepare-rollback-backup.js && \
    chmod +x /app/healthcheck.sh

RUN mkdir -p /app/backups /app/data && chown bun:bun /app/backups /app/data
VOLUME ["/app/backups", "/app/data"]
ENV DB_PATH=/app/data

# Spotify integration has no working official-API path for this app anymore --
# Spotify's Feb 2026 policy blocks the entire Web API (OAuth and Client
# Credentials alike) for apps whose owner lacks Premium (see
# src/core/clients/spotify-scraper.ts). spotifyscraper bootstraps its own
# anonymous token from Spotify's public web-player infra instead, independent
# of any app we register. Isolated in its own venv so it never touches system
# pip. Alpine-specific; the slim/debian RUNTIME_IMAGE override isn't in active
# use (compose always builds alpine) so isn't handled here.
# Audio analysis for DJ-style playlist ordering (core/audio/): ffmpeg decodes
# a ~45s excerpt of each track, streamed from Plex over HTTP, to raw PCM; BPM,
# key and energy are computed in-process.
RUN apk add --no-cache ffmpeg

RUN apk add --no-cache python3 py3-pip && \
    python3 -m venv /opt/spotify-scraper-venv && \
    /opt/spotify-scraper-venv/bin/pip install --no-cache-dir spotifyscraper==3.9.2
ENV SPOTIFY_SCRAPER_PYTHON=/opt/spotify-scraper-venv/bin/python3
COPY deploy/docker/spotify_bridge.py /app/spotify_bridge.py

# YouTube Music playlist import, same shape of problem as Spotify above: no
# simple public REST endpoint exists, so ytmusicapi's anonymous (no-login)
# playlist read is shelled out to via its own bridge script and venv --
# isolated from the spotify-scraper venv so the two scrapers' dependency
# trees never collide.
# The same venv also carries yt-dlp for the built-in downloader's YouTube
# source (core/acquire/sources/youtube.ts), which replaces the lidatube
# container. Unpinned on purpose: YouTube breaks old yt-dlp releases within
# weeks (confirmed: a July build got HTTP 403 in December), so each image
# build takes the current one. [default] pulls in yt-dlp-ejs, which runs
# YouTube's player JS through Bun (already the runtime here).
RUN python3 -m venv /opt/youtube-music-venv && \
    /opt/youtube-music-venv/bin/pip install --no-cache-dir ytmusicapi==1.12.1 "yt-dlp[default]"
ENV YOUTUBE_MUSIC_SCRAPER_PYTHON=/opt/youtube-music-venv/bin/python3
ENV YTDLP_PATH=/opt/youtube-music-venv/bin/yt-dlp
COPY deploy/docker/youtube_music_bridge.py /app/youtube_music_bridge.py

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["/app/healthcheck.sh"]

USER bun
CMD ["bun", "dist/server/index.js"]
