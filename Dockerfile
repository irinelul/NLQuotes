FROM node:26-slim AS build
WORKDIR /app

COPY package*.json ./
RUN npm ci --include=dev
COPY . .

ARG TENANT_ID=northernlion
ENV TENANT_ID=${TENANT_ID}
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit

FROM node:26-slim
WORKDIR /app

ARG TENANT_ID=northernlion
ARG PORT=8080
ENV TENANT_ID=${TENANT_ID} PORT=${PORT} NODE_ENV=production
EXPOSE ${PORT}

COPY --from=build /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY package.json index.js ./
COPY models ./models
COPY tenants ./tenants
COPY utils ./utils
COPY migrations ./migrations
COPY scripts ./scripts

USER node
CMD ["node", "--trace-warnings", "index.js"]
