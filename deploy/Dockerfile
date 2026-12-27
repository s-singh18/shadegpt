# One Dockerfile, two images (build context: the repository root):
#   web    the Next.js app: UI + API over SQLite. Holds only sealed blobs; runs on any host.
#   agent  the Shade Agent. Built to run inside a TEE (Phala Cloud / dstack, Intel TDX); see
#          agent.dstack.yaml. Its image digest determines the enclave measurement users verify.

ARG NODE_IMAGE=node:24-bookworm-slim

# ---- workspace deps ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS deps
WORKDIR /repo
RUN corepack enable
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY app/package.json app/
COPY agent/package.json agent/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile

# ---- web build ---------------------------------------------------------------------------------
FROM deps AS build-web
COPY packages/shared packages/shared
COPY app app
# Baked into the client bundle: the server can't change what the browser trusts.
ARG NEXT_PUBLIC_ENCLAVE_MEASUREMENTS=""
ARG NEXT_PUBLIC_ALLOW_DEV_ENCLAVE=""
ARG NEXT_PUBLIC_DEV_WALLET=""
ARG NEXT_PUBLIC_SOLANA_CLUSTER="devnet"
ARG NEXT_PUBLIC_SOLANA_RPC_URL=""
ARG NEXT_PUBLIC_VAULT_PROGRAM_ID=""
ENV NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_ENCLAVE_MEASUREMENTS=${NEXT_PUBLIC_ENCLAVE_MEASUREMENTS} \
    NEXT_PUBLIC_ALLOW_DEV_ENCLAVE=${NEXT_PUBLIC_ALLOW_DEV_ENCLAVE} \
    NEXT_PUBLIC_DEV_WALLET=${NEXT_PUBLIC_DEV_WALLET} \
    NEXT_PUBLIC_SOLANA_CLUSTER=${NEXT_PUBLIC_SOLANA_CLUSTER} \
    NEXT_PUBLIC_SOLANA_RPC_URL=${NEXT_PUBLIC_SOLANA_RPC_URL} \
    NEXT_PUBLIC_VAULT_PROGRAM_ID=${NEXT_PUBLIC_VAULT_PROGRAM_ID}
RUN cd app && pnpm build && node scripts/prepare-standalone.mjs

# ---- agent build -------------------------------------------------------------------------------
FROM deps AS build-agent
COPY packages/shared packages/shared
COPY agent agent
RUN cd agent && pnpm build

# ---- image: web --------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 DB_PATH=/data/shade.sqlite
RUN mkdir -p /data && chown node:node /data
WORKDIR /srv
COPY --from=build-web --chown=node:node /repo/app/.next/standalone ./
USER node
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/api/me').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "app/server.js"]

# ---- image: agent ------------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS agent
ENV NODE_ENV=production AGENT_PORT=8080 AGENT_DATA_DIR=/tmp/agent
WORKDIR /agent
COPY --from=build-agent /repo/agent/dist/main.mjs ./main.mjs
# Orca's math core is WASM, read from next to the bundle (agent/scripts/copy-wasm.mjs).
COPY --from=build-agent /repo/agent/dist/*.wasm ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "main.mjs"]
