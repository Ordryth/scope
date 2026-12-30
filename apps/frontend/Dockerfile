FROM node:22-bookworm-slim AS build
WORKDIR /scope
RUN npm install --global pnpm@8.15.9
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/frontend/package.json apps/frontend/package.json
RUN pnpm --filter @scope/dashboard install --frozen-lockfile
COPY apps/frontend/next.config.mjs apps/frontend/tsconfig.json apps/frontend/postcss.config.js apps/frontend/tailwind.config.js apps/frontend/
COPY apps/frontend/public apps/frontend/public
COPY apps/frontend/src apps/frontend/src
ARG NEXT_PUBLIC_AUTH_MODE=key
ARG NEXT_PUBLIC_SITE_URL
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
ENV NEXT_PUBLIC_AUTH_MODE=$NEXT_PUBLIC_AUTH_MODE NEXT_STANDALONE=1 NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @scope/dashboard build

FROM node:22-bookworm-slim
WORKDIR /scope
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /scope/apps/frontend/.next/standalone ./
COPY --from=build --chown=node:node /scope/apps/frontend/.next/static ./apps/frontend/.next/static
COPY --from=build --chown=node:node /scope/apps/frontend/public ./apps/frontend/public
USER node
EXPOSE 3000
CMD ["node", "apps/frontend/server.js"]
