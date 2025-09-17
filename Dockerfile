# Simple production Dockerfile for Node.js Express app
# Multi-stage build to keep runtime image small

FROM node:22-alpine AS base
WORKDIR /app
COPY package*.json ./

FROM base AS prod-deps
RUN npm install --omit=dev --no-audit --no-fund

FROM base AS builder
RUN npm install --no-audit --no-fund
COPY . .

# Final runtime image
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Copy only necessary files
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package*.json ./
COPY server.js ./
COPY system_prompt.md ./

# Default port used by the app
ENV PORT=3000
EXPOSE 3000

# Use a non-root user for security
RUN addgroup -S nodegrp && adduser -S nodeusr -G nodegrp
USER nodeusr

CMD ["node", "server.js"]
