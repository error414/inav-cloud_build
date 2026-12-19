# The build context is the repository root (because of npm workspaces and the shared lockfile).
# The target stage (dev / prod) is selected by APP_ENV in .env.

FROM node:24-alpine AS base
# git: resolving the commit from a git ref (git ls-remote)
RUN apk add --no-cache git

FROM base AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/admin/package.json apps/admin/
COPY apps/api/package.json apps/api/
COPY apps/client/package.json apps/client/
COPY apps/worker/package.json apps/worker/
COPY packages/selection/package.json packages/selection/
RUN npm ci --workspace @inav-cloud-build/api
# The shared rules of compile tags; the app imports its compiled form.
COPY packages/selection/ packages/selection/
RUN npm run build --workspace @inav-cloud-build/selection

FROM deps AS dev
WORKDIR /app/apps/api
COPY apps/api/ ./
ENV NODE_ENV=development
EXPOSE 3000
CMD ["npm", "run", "dev"]

FROM deps AS build
WORKDIR /app/apps/api
COPY apps/api/ ./
RUN npm run build

FROM base AS prod
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY apps/admin/package.json apps/admin/
COPY apps/api/package.json apps/api/
COPY apps/client/package.json apps/client/
COPY apps/worker/package.json apps/worker/
COPY packages/selection/package.json packages/selection/
RUN npm ci --workspace @inav-cloud-build/api --omit=dev && npm cache clean --force
WORKDIR /app/apps/api
COPY --from=build /app/packages/selection/dist /app/packages/selection/dist
COPY --from=build /app/apps/api/dist ./dist
COPY apps/api/migrations ./migrations
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
