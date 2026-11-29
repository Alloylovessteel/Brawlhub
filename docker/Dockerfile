# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim

WORKDIR /app

# The bot runs from TypeScript via tsx, so devDependencies must be installed too.
# .dockerignore keeps .env, .git, node_modules, and local SQL artifacts out of the image.
COPY . .
RUN npm ci --include=dev

ENV NODE_ENV=production

CMD ["npm", "run", "bot:start"]
