#!/bin/sh
# Run from the repository root on a Docker host with the target architecture.
set -eu
docker compose build game
platform=$(docker image inspect ym-room-server:local --format '{{.Os}}-{{.Architecture}}')
mkdir -p standalone-release
archive="standalone-release/ym-room-${platform}.tar.gz"
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
docker image save -o "$work/image.tar" ym-room-server:local
sed 's/^    build: \.$/    pull_policy: never/' compose.yaml > "$work/compose.yaml"
cp docs/RUST_SERVER.md "$work/README.md"
cat > "$work/start.sh" <<'START'
#!/bin/sh
set -eu
cd "$(dirname "$0")"
docker image load --input image.tar
docker compose up -d --no-build --pull never --wait
START
chmod +x "$work/start.sh"
tar -czf "$archive" -C "$work" README.md compose.yaml start.sh image.tar
printf 'Created %s\n' "$archive"
