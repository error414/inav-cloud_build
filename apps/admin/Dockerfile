# The build context is the repository root. APP_ENV in .env selects the target (dev / prod).
# Both targets listen on port 5173 and serve the /admin/ path, so the Caddy
# configuration is the same in both environments.

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/admin/package.json apps/admin/
COPY apps/api/package.json apps/api/
COPY apps/client/package.json apps/client/
COPY apps/worker/package.json apps/worker/
COPY packages/selection/package.json packages/selection/
RUN npm ci --workspace @inav-cloud-build/admin
# The shared rules of compile tags; the app imports its compiled form.
COPY packages/selection/ packages/selection/
RUN npm run build --workspace @inav-cloud-build/selection

FROM deps AS dev
WORKDIR /app/apps/admin
COPY apps/admin/ ./
EXPOSE 5173
CMD ["npm", "run", "dev"]

FROM deps AS build
WORKDIR /app/apps/admin
COPY apps/admin/ ./
RUN npm run build

FROM caddy:2-alpine AS prod
COPY apps/admin/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/admin/dist /srv
EXPOSE 5173
