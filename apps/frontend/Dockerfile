ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /scope
RUN npm install --global pnpm@8.15.9
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/frontend/package.json apps/frontend/package.json
COPY apps/cli/package.json apps/cli/package.json
COPY apps/mcp/package.json apps/mcp/package.json
RUN pnpm --filter @scope/dashboard --filter @scope/mcp... install --frozen-lockfile
COPY tsconfig.base.json LICENSE NOTICE BRAND-LICENSE.md ./
COPY apps/cli/tsconfig.json apps/cli/LICENSE apps/cli/NOTICE apps/cli/README.md apps/cli/
COPY apps/cli/src apps/cli/src
COPY apps/mcp/src apps/mcp/src
COPY apps/mcp/README.md apps/mcp/README.md
COPY apps/mcp/scripts apps/mcp/scripts
COPY apps/frontend/scripts apps/frontend/scripts
COPY apps/frontend/licenses apps/frontend/licenses
COPY apps/frontend/next.config.mjs apps/frontend/tsconfig.json apps/frontend/postcss.config.js apps/frontend/tailwind.config.js apps/frontend/
COPY apps/frontend/public apps/frontend/public
COPY apps/frontend/src apps/frontend/src
ARG NEXT_PUBLIC_AUTH_MODE=key
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_DESKTOP_FRAME_ORIGINS
ENV NEXT_PUBLIC_DESKTOP_FRAME_ORIGINS=$NEXT_PUBLIC_DESKTOP_FRAME_ORIGINS
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
ENV NEXT_PUBLIC_AUTH_MODE=$NEXT_PUBLIC_AUTH_MODE NEXT_STANDALONE=1 NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @scope/dashboard build

FROM ${NODE_IMAGE}
WORKDIR /scope
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /scope/apps/frontend/.next/standalone ./
COPY --from=build --chown=node:node /scope/apps/frontend/.next/static ./apps/frontend/.next/static
COPY --from=build --chown=node:node /scope/apps/frontend/public ./apps/frontend/public
USER node
EXPOSE 3000
CMD ["node", "apps/frontend/server.js"]
