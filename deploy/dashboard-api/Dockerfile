ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}
WORKDIR /app
RUN npm install --global pnpm@8.15.9
COPY . .
RUN pnpm install --frozen-lockfile && pnpm -r --filter @scope/api... --filter @scope/worker... run build && node apps/api/scripts/package-runner.mjs
RUN install -d -m 0755 /usr/local/share/scope-rds
ADD --chmod=0644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /usr/local/share/scope-rds/global-bundle.pem
RUN chmod 0755 /usr/local/share/scope-rds
ENV NODE_EXTRA_CA_CERTS=/usr/local/share/scope-rds/global-bundle.pem
USER node
RUN node --input-type=module -e "import { readFileSync } from 'node:fs'; import { createSecureContext } from 'node:tls'; createSecureContext({ ca: readFileSync(process.env.NODE_EXTRA_CA_CERTS) }); await import('./apps/api/dist/server.js');"
EXPOSE 3000
CMD ["node","apps/api/dist/index.js"]
