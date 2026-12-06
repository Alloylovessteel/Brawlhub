# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim

WORKDIR /app

# SVG images (club logs, reports, charts) render text through librsvg/Pango,
# which needs real font files. The slim base ships none, so every glyph would
# render as a missing-glyph box.
#
# - fonts-dejavu-core: Latin text (the look the existing layouts use)
# - fonts-noto-core:   non-CJK scripts and symbols (Thai, Canadian Aboriginal,
#                      Mongolian, math alphanumerics, Noto Sans Symbols2, ...)
# - fonts-noto-cjk:    Chinese, Japanese and Korean
# - fonts-symbola:     older emoji drawn as vector outlines
#
# Do not install fonts-noto-color-emoji: librsvg converts SVG text to paths and
# drops bitmap/COLR color glyphs, which leaves blank spaces (or boxes) instead
# of emoji. The monochrome Noto Emoji font copied below is used instead.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    fontconfig \
    fonts-dejavu-core \
    fonts-noto-core \
    fonts-noto-cjk \
    fonts-symbola \
  && rm -rf /var/lib/apt/lists/*

# Noto Emoji (SIL OFL 1.1) covers newer emoji codepoints that Symbola and
# Noto Sans Symbols2 do not, such as U+1FAE7 BUBBLES. It is vendored so the
# image build never depends on a third-party download.
COPY apps/bot/assets/fonts/NotoEmoji-VariableFont_wght.ttf /usr/share/fonts/truetype/noto/NotoEmoji-VariableFont_wght.ttf

# Fail the build if a representative codepoint from real club/player names
# loses coverage: Latin, Han, Kana, Hangul, Thai, math alphanumerics and both
# older and newer emoji.
RUN set -eux; \
  fc-cache -f; \
  for cp in 0041 6768 30C4 AF43 0E17 1D4E2 1F380 1F994 1F7E2 1FAE7; do \
    if [ -z "$(fc-list ":charset=$cp")" ]; then \
      echo "No installed font covers U+$cp"; \
      exit 1; \
    fi; \
  done

# The bot runs from TypeScript via tsx, so devDependencies must be installed too.
# .dockerignore keeps .env, .git, node_modules, and local SQL artifacts out of the image.
COPY package.json package-lock.json .npmrc ./
COPY apps/*/package.json apps/*/
COPY packages/*/package.json packages/*/
RUN npm ci --include=dev

COPY . .

USER node

# Optional short commit hash baked in at build time so `/help status` can show
# exactly which build is deployed.
ARG BRAWLHUB_COMMIT=""
ENV NODE_ENV=production
ENV BRAWLHUB_COMMIT=$BRAWLHUB_COMMIT

CMD ["npm", "run", "bot:start"]
