FROM node:22-alpine

# ffmpeg is only needed for the optional WebM -> MP4 export button.
RUN apk add --no-cache ffmpeg tini

WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0 FFMPEG_THREADS=2

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY scripts ./scripts
COPY server ./server
COPY public ./public

# Generate the vendored MediaPipe runtime + mesh topology inside the image.
RUN npm run vendor && rm -rf scripts

# Non-root process; transcode scratch files live in /tmp.
RUN addgroup -S app && adduser -S -G app app && mkdir -p /tmp/faceswaa-work && chown -R app:app /tmp/faceswaa-work
USER app

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
