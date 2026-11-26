# Filamentkassen — personal filament inventory (spools + boxes + barcode scanning)
#
# Written for the Yggdrasil panel ("rune" pattern A — we own the command):
#   * the panel clears the entrypoint and runs `exec node server.js` as its
#     own uid (e.g. 999:982), so the image must start and stop cleanly as
#     ANY uid — no user in /etc/passwd is assumed;
#   * all state lives in /data (the panel bind-mounts the server's data dir
#     there and owns it, so we must never chown or pre-seed anything there);
#   * the panel publishes the rune's `default` container port (8080) to an
#     allocated host port, so we bind a fixed port, not a panel-supplied one;
#   * logs go to stdout; the one-time ready line is "Listening on :8080".

# ---- build stage: bundle the frontend, keep production deps only ----
FROM node:26-alpine AS build
WORKDIR /src
COPY app/package.json app/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY app/ ./
# esbuild bundles web/main.js -> web/app.bundle.js (Safari has no
# BarcodeDetector, so the zxing scanner ships in the bundle);
# make-icons generates the PWA PNGs; then prune the dev-only packages
# (esbuild, zxing) out of node_modules.
RUN npm run build \
 && npm run icons \
 && npm prune --omit=dev --no-audit --no-fund

# ---- runtime: nothing but the app, its prod deps and a writable /data ----
FROM node:26-alpine
ENV NODE_ENV=production \
    DATA_DIR=/data
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/package.json ./
COPY --from=build /src/server.js ./
COPY --from=build /src/lib ./lib
COPY --from=build /src/seed ./seed
COPY --from=build /src/web ./web
# The panel mounts the server's data directory here; the app creates the
# SQLite database inside it on first start. No baked-in state.
VOLUME /data
EXPOSE 8080
CMD ["node", "server.js"]
