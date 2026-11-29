FROM node:20-bookworm-slim

WORKDIR /app

# Install production dependencies and Google Chrome with all required Linux libraries
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && (npx patchright install --with-deps chrome || npx patchright install --with-deps chromium)

# Copy application source
COPY . .

# Ensure runtime directories exist
RUN mkdir -p doc_file sessions logs user-data

ENV NODE_ENV=production \
    DOCKER_CONTAINER=1 \
    IVAC_PANEL_HOST=0.0.0.0 \
    IVAC_PANEL_NO_OPEN=1 \
    IVAC_HEADLESS=1

EXPOSE 3000 4370

CMD ["npm", "start"]
