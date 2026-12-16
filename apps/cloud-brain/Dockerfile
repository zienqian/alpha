# syntax=docker/dockerfile:1
# Build context: repository root (../../) so workspace packages (@alpha/adk, @alpha/provider, @alpha/coding-agent) resolve cleanly.

FROM oven/bun:1.4.4-alpine AS builder

WORKDIR /workspace

COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY packages ./packages
COPY apps/cloud-brain ./apps/cloud-brain

RUN bun install --frozen-lockfile --ignore-scripts
RUN bun run --cwd packages/provider build \
 && bun run --cwd packages/adk build \
 && bun run --cwd packages/adk-artifact build \
 && bun run --cwd packages/adk-context build \
 && bun run --cwd packages/adk-trace build \
 && bun run --cwd packages/coding-agent build \
 && bun run --cwd apps/cloud-brain build

FROM oven/bun:1.4.4-alpine

WORKDIR /workspace
COPY --from=builder /workspace/package.json ./
COPY --from=builder /workspace/node_modules ./node_modules
COPY --from=builder /workspace/packages ./packages
COPY --from=builder /workspace/apps/cloud-brain ./apps/cloud-brain

ENV BRAIN_HOST=0.0.0.0 \
    BRAIN_PORT=8081

EXPOSE 8081

USER bun
ENTRYPOINT ["bun", "--no-env-file", "apps/cloud-brain/dist/index.js"]
