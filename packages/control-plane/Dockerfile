# Vibevarium control plane — node 22, pnpm workspace, tsx.
# Build context MUST be the monorepo root (ECS infra passes packages/infra/../../..).
# NOTE: the control-plane GUI is served from CloudFront at platform.<domain>,
# NOT this image — only the standalone app template is pre-installed and built
# here so initial scaffold deploys can symlink node_modules and copy dist/web
# without committing dist/ to generated app repos.

# ── Stage 1: install & pre-build the standalone app template (outside workspace)
FROM node:22-slim AS templatebuild
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
WORKDIR /app/templates/app
COPY templates/app/ ./
COPY packages/ui/src/ ./src/web/ui/
COPY packages/ui/src/assets/favicon.svg ./public/favicon.svg
RUN pnpm install --frozen-lockfile \
  && pnpm run build

# ── Stage 2: the control plane runtime
FROM node:22-slim AS base
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
RUN npm install -g tsx@4

WORKDIR /app

# Copy workspace root manifests + npmrc
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .npmrc ./
COPY patches/ patches/

# Copy all package manifests (pnpm needs them for workspace resolution)
COPY packages/control-plane/package.json packages/control-plane/
COPY packages/template/package.json packages/template/
COPY packages/auth/package.json packages/auth/
COPY packages/dev-issuer/package.json packages/dev-issuer/
COPY packages/fake-oauth/package.json packages/fake-oauth/
COPY packages/cli/package.json packages/cli/
COPY packages/edge-gateway/package.json packages/edge-gateway/

# Install all workspace deps (control-plane has heavy transitive deps)
RUN pnpm install --frozen-lockfile

# Copy all source (control-plane imports from sibling packages)
COPY packages/ packages/

# Carry the pre-installed, pre-built standalone app template into the runtime image.
COPY --from=templatebuild /app/templates/app /app/templates/app

WORKDIR /app/packages/control-plane

ENV NODE_ENV=production
EXPOSE 4100

CMD ["tsx", "src/main.ts"]
