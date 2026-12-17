#!/usr/bin/env bash
# Pull the CI PostgreSQL image and print the reference that was pulled.
# Docker Hub comes first. Its anonymous pull limit answers 429 at once; then
# Google's Docker Hub mirror and the Amazon ECR Public copy of the Docker
# official images, which serve the same digest and have their own anonymous
# limits. Keep PRIMARY equal to the db image of docker-compose.yml.
set -euo pipefail
PRIMARY="postgres:18.6@sha256:74935e72241653ca55e0414067e6d8763aceb8a810eb51b452253ec3dcfc4336"
BACKUPS=("mirror.gcr.io/library/${PRIMARY}" "public.ecr.aws/docker/library/${PRIMARY}")
RETRY_SECONDS="${PRKS_PULL_RETRY_SECONDS:-15}"
# A digest reference names one image, so a copy from an earlier step serves.
for image in "$PRIMARY" "${BACKUPS[@]}"; do
  if docker image inspect "$image" >/dev/null 2>&1; then
    echo "$image"
    exit 0
  fi
done
for round in 1 2; do
  for image in "$PRIMARY" "${BACKUPS[@]}"; do
    # A stalled registry must not hold the job before the next one is tried.
    if timeout 300 docker pull --quiet "$image" >/dev/null; then
      if [[ "$image" != "$PRIMARY" ]]; then
        echo "::warning title=PostgreSQL image::Docker Hub refused the pull; using ${image%%@*}" >&2
      fi
      echo "$image"
      exit 0
    fi
  done
  [[ "$round" -eq 2 ]] || sleep "$RETRY_SECONDS"
done
echo "::error title=PostgreSQL image::No registry served ${PRIMARY%%@*}" >&2
exit 1
