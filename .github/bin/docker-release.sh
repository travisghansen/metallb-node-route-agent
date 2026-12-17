#!/bin/bash

set -o pipefail

echo "$DOCKER_PASSWORD" | docker login         -u "$DOCKER_USERNAME" --password-stdin || exit 1
echo "$GHCR_PASSWORD"   | docker login ghcr.io -u "$GHCR_USERNAME"   --password-stdin || exit 1

export DOCKER_ORG="travisghansen"
export DOCKER_PROJECT="metallb-node-route-agent"
export DOCKER_REPO="${DOCKER_ORG}/${DOCKER_PROJECT}"

export GHCR_ORG="travisghansen"
export GHCR_PROJECT="metallb-node-route-agent"
export GHCR_REPO="ghcr.io/${GHCR_ORG}/${GHCR_PROJECT}"

# attempts for the full multi-platform build, layers which already succeeded
# are cached by the builder so a retry only redoes what failed
BUILD_ATTEMPTS="${BUILD_ATTEMPTS:-3}"

# build and push all platforms with the given tag
build_and_push() {
  local tag="$1"
  local attempt
  for ((attempt = 1; attempt <= BUILD_ATTEMPTS; attempt++)); do
    if docker buildx build --progress plain --pull --push --platform "${DOCKER_BUILD_PLATFORM}" -t "${DOCKER_REPO}:${tag}" -t "${GHCR_REPO}:${tag}" .; then
      return 0
    fi
    echo "build attempt ${attempt}/${BUILD_ATTEMPTS} failed"
    if ((attempt < BUILD_ATTEMPTS)); then
      sleep $((attempt * 30))
    fi
  done
  return 1
}

if [[ $GITHUB_REF == refs/tags/* ]]; then
  export GIT_TAG=${GITHUB_REF#refs/tags/}
else
  export GIT_BRANCH=${GITHUB_REF#refs/heads/}
fi

if [[ -n "${GIT_TAG}" ]]; then
  build_and_push "${GIT_TAG}"
elif [[ -n "${GIT_BRANCH}" ]]; then
  if [[ "${GIT_BRANCH}" == "master" ]]; then
    build_and_push latest
  else
    build_and_push "${GIT_BRANCH}"
  fi
else
  :
fi
