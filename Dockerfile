# Jam for SoundCloud — production image
FROM node:22-alpine

WORKDIR /app

# Install dependencies first (better layer caching)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App code
COPY server.js ./
COPY public ./public

# links.json lives on a mounted volume at /data (see fly.toml)
ENV NODE_ENV=production
ENV PORT=3000
ENV LINKS_FILE=/data/links.json

EXPOSE 3000

CMD ["node", "server.js"]
