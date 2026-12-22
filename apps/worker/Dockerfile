# Build from the repository root: docker build -f apps/worker/Dockerfile .
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @ptp/worker... --filter price-track-pro && pnpm --filter @ptp/worker build && pnpm --filter @ptp/worker deploy --prod --legacy /out

FROM node:22-slim
WORKDIR /app
COPY --from=build /out/package.json ./
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/dist ./dist
USER node
ENV NODE_ENV=production
CMD ["node", "dist/main.js"]
