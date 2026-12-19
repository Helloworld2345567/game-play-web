FROM node:24-bookworm-slim AS frontend
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY *.config.ts tsconfig.json index.html ./
COPY public ./public
COPY src ./src
COPY tests ./tests
COPY rust-server/rules.ts ./rust-server/
RUN npm run build:standalone

FROM rust:1.91-bookworm AS backend
WORKDIR /build/rust-server
COPY rust-server/Cargo.toml rust-server/Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release --locked -j 3
COPY public/_headers ../public/_headers
COPY --from=frontend /build/rust-server/generated ./generated
COPY rust-server/src ./src
RUN touch src/main.rs && cargo build --release --locked -j 3

FROM debian:bookworm-slim
WORKDIR /app
RUN install -d -o 10001 -g 10001 -m 700 /data
COPY --from=backend /build/rust-server/target/release/ym-room-server /usr/local/bin/
COPY --from=frontend /build/standalone-dist ./assets
ENV BIND_ADDR=0.0.0.0:8080 DATA_DIR=/data ASSET_DIR=/app/assets
USER 10001:10001
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=20s --timeout=5s --start-period=5s --retries=3 CMD ["ym-room-server", "healthcheck"]
ENTRYPOINT ["ym-room-server"]
