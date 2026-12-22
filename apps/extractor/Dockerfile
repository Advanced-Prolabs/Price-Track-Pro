# Build from the repository root: docker build -f apps/extractor/Dockerfile .
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @ptp/extractor... --filter price-track-pro && pnpm --filter @ptp/extractor build && pnpm --filter @ptp/extractor deploy --prod --legacy /out

# The version must match the playwright version in package.json.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
COPY --from=build --chown=pwuser:pwuser /out/package.json ./
COPY --from=build --chown=pwuser:pwuser /out/node_modules ./node_modules
COPY --from=build --chown=pwuser:pwuser /out/dist ./dist
USER pwuser
ENV NODE_ENV=production
CMD ["node", "dist/main.js"]
