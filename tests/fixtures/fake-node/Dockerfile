ARG BASE_IMAGE=ubuntu:24.04
FROM ${BASE_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive
ENV SHELL=/bin/bash
ENV TERM=xterm-256color
ENV COLORTERM=truecolor
ENV LANG=C.UTF-8

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      curl \
      file \
      git \
      jq \
      less \
      nodejs \
      npm \
      openssh-client \
      procps \
      python3 \
      python3-pip \
      ripgrep \
      tmux \
      tree \
      unzip \
      vim-tiny \
      wget \
      zsh && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /root/.claude /root/.codex

COPY entrypoint.sh /usr/local/bin/fake-node-entrypoint.sh
RUN chmod +x /usr/local/bin/fake-node-entrypoint.sh

EXPOSE 4748

ENTRYPOINT ["/usr/local/bin/fake-node-entrypoint.sh"]
