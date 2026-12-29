FROM node:22-bookworm-slim
WORKDIR /app
RUN npm install --global pnpm@8.15.9
COPY . .
RUN pnpm install --frozen-lockfile && pnpm -r --filter @scope/api... --filter @scope/worker... run build && node apps/api/scripts/package-runner.mjs
ADD --chmod=0644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/rds-bundle.pem
USER node
EXPOSE 3000
CMD ["node","apps/api/dist/index.js"]
