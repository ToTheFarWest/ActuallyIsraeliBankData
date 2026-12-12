# Use Puppeteer's official image (includes Chromium + compatible runtime libraries).
# Node >= 22 is required by @actual-app/api 26.12; this image ships Node 24.
FROM ghcr.io/puppeteer/puppeteer:24.43.1

# Older images ran as uid 999, which owns the mounted data/ directory on the server.
# Keep that uid so the importer can still write its budget copy and failure screenshots.
USER root
RUN usermod -u 999 pptruser && chown -R pptruser:pptruser /home/pptruser
USER pptruser

# Create app directory
WORKDIR /usr/src/app

# Copy package files and install deps
COPY package.json package-lock.json ./
RUN npm ci --production

# Copy source files
COPY tsconfig.json .
COPY src ./src

# Run the app (expects config.json to be mounted or provided)
CMD ["npm", "start"]
