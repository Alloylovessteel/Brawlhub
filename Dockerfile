# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim

WORKDIR /app

# SVG images (club logs, reports, charts) render text through librsvg/Pango,
# which needs real font files. The slim base ships none, so every glyph would
# render as a missing-glyph box.
RUN apt-get update \
  && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

# The bot runs from TypeScript via tsx, so devDependencies must be installed too.
# .dockerignore keeps .env, .git, node_modules, and local SQL artifacts out of the image.
COPY package.json package-lock.json .npmrc ./
COPY apps/*/package.json apps/*/
COPY packages/*/package.json packages/*/
RUN npm ci --include=dev

COPY . .

USER node

ENV NODE_ENV=production

CMD ["npm", "run", "bot:start"]
