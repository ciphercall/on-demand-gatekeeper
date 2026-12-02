# syntax=docker/dockerfile:1
#
# On-Demand Gatekeeper — the only always-on component for an on-demand webapp.
# Tiny image: node:20-alpine + docker CLI. No runtime npm dependencies.
FROM node:20-alpine

# docker CLI drives the target stack on the host daemon; git is required by the
# provisioner to compute the repo SHA and to fetch/reset managed projects.
RUN apk add --no-cache docker-cli docker-cli-compose git

WORKDIR /app
COPY src ./src
COPY config ./config
COPY showcase ./showcase
COPY deploy ./deploy

ENV NODE_ENV=production
EXPOSE 8010 8023

# Fleet mode is the default. The legacy single-project entrypoint remains at
# src/server.js for rollback and per-project use.
CMD ["node", "src/fleet-server.js"]
