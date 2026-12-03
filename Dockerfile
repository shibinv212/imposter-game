# ── Build stage ───────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app

# Copy dependency manifests first (layer cache)
COPY package*.json ./

# Install production deps only
RUN npm ci --omit=dev

# ── Runtime stage ─────────────────────────────
FROM node:20-alpine

WORKDIR /app

# Copy installed modules from builder
COPY --from=builder /app/node_modules ./node_modules

# Copy application source
COPY server.js     ./
COPY public/       ./public/

# users.json is created at runtime — seed an empty one
# so the volume mount works even on first run
RUN echo '{}' > users.json

# Expose game port
EXPOSE 3000

# Run as non-root for security
USER node

CMD ["node", "server.js"]
