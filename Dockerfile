# docker buildx build --platform linux/amd64,linux/arm64 .
FROM node:krypton-bookworm-slim AS build

ENV DEBIAN_FRONTEND=noninteractive

ARG TARGETPLATFORM
ARG BUILDPLATFORM

RUN echo "I am running build on $BUILDPLATFORM, building for $TARGETPLATFORM"

# install build deps
#RUN apt-get update && apt-get install -y python3 make cmake gcc g++

WORKDIR /app

COPY package*.json ./
# retry, node occasionally crashes under qemu emulation and the registry can flake
RUN for i in 1 2 3; do \
    npm install --omit=dev && exit 0; \
    echo "npm install failed (attempt $i), retrying"; sleep $((i * 10)); \
  done; exit 1
COPY . .

######################
# actual image
######################
FROM node:krypton-bookworm-slim

LABEL org.opencontainers.image.source https://github.com/travisghansen/metallb-node-route-agent

ENV DEBIAN_FRONTEND=noninteractive
ENV NODE_ENV=production

ARG TARGETPLATFORM
ARG BUILDPLATFORM
ARG TARGETARCH
ARG KUBECTL_VERSION=v1.38.0

RUN echo "I am running on final $BUILDPLATFORM, building for $TARGETPLATFORM"

RUN apt-get -o Acquire::Retries=5 update && \
  cd ~ && \
  apt-get -o Acquire::Retries=5 install -y iproute2 xz-utils conntrack ipset iptables wget curl jq less ipvsadm telnet dnsutils netcat-openbsd net-tools iputils-ping tcpdump && \
  wget --tries=5 --waitretry=5 --retry-connrefused -O idemptables.tar.xz https://xyne.dev/projects/idemptables/src/idemptables-2012.tar.xz && \
  tar -Jxvf idemptables.tar.xz && \
  rm -f idemptables.tar.xz && \
  install -o root -g root -m 0755 idemptables-2012/idemptables /usr/sbin/idemptables && \
  rm -rf idemptables-2012/ && \
  sed -i 's:#!/bin/sh:#!/bin/bash:g' /usr/sbin/idemptables && \
  curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -O https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl && \
  curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors -O https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl.sha256 && \
  echo "$(cat kubectl.sha256)  kubectl" | sha256sum -c && \
  install -o root -g root -m 0755 kubectl /usr/local/bin/kubectl && \
  rm -f kubectl kubectl.sha256 && \
  rm -rf /var/lib/apt/lists/*

COPY --from=build /app /app

WORKDIR /app

CMD [ "node", "agent.js" ]
