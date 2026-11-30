FROM node:20-bookworm-slim

WORKDIR /app

# Install production dependencies, Xvfb + Fluxbox + DBus + Desktop Fonts + VNC, and Chrome/Chromium
COPY package.json package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11vnc novnc fluxbox dbus \
      fontconfig fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
    && fc-cache -f && rm -rf /var/lib/apt/lists/* \
    && npm ci --omit=dev \
    && (npx patchright install --with-deps chrome || npx patchright install --with-deps chromium)

# Copy application source
COPY . .

# Ensure runtime directories exist
RUN mkdir -p doc_file sessions logs user-data

ENV NODE_ENV=production \
    DOCKER_CONTAINER=1 \
    IVAC_PANEL_HOST=0.0.0.0 \
    IVAC_PANEL_NO_OPEN=1 \
    IVAC_HEADLESS=0 \
    IVAC_BLOCK_ASSETS=0

EXPOSE 3000 4370

CMD ["npm", "start"]
