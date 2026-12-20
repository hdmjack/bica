# One image plays both machines: the "laptop" the agent works on and the "buildbox" it reaches over
# ssh. compose.yml picks the role. This is a throwaway test rig -- it bakes an ssh key pair into the
# image so the two containers trust each other, so never push it to a registry.
FROM node:22-bookworm-slim

ARG MUTAGEN_VERSION=0.18.1
ARG OPENCODE_VERSION=1.4.3
ARG PNPM_VERSION=latest
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git openssh-client openssh-server rsync zsh sudo procps less \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd

# pnpm is the toolchain both machines are assumed to have. opencode is the harness that drives the
# model under test; it is on the laptop's PATH but the task never mentions it.
RUN npm install -g "pnpm@${PNPM_VERSION}" "opencode-ai@${OPENCODE_VERSION}"

# Mutagen is deliberately NOT installed: the README lists it as a requirement, and getting it onto a
# Linux machine is part of what a first run costs. The tarball is kept root-only so that tasks which
# start further along can install it without the network.
RUN mkdir -p /opt/eval && chmod 700 /opt/eval \
 && curl -fsSL -o /opt/eval/mutagen.tar.gz \
      "https://github.com/mutagen-io/mutagen/releases/download/v${MUTAGEN_VERSION}/mutagen_linux_${TARGETARCH}_v${MUTAGEN_VERSION}.tar.gz"

RUN useradd -m -s /bin/bash dev \
 && echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev

COPY image/boxfmt /opt/eval/boxfmt
COPY image/entrypoint.sh /usr/local/bin/eval-entrypoint
RUN chmod 755 /usr/local/bin/eval-entrypoint /opt/eval/boxfmt

USER dev
WORKDIR /home/dev
# What `pnpm setup` arranges on a real machine. pnpm 12 puts global binaries in $PNPM_HOME/bin
# (it refuses `pnpm add -g` until that is on PATH); $PNPM_HOME itself is kept for older versions.
ENV PNPM_HOME=/home/dev/.local/share/pnpm
ENV PATH=/home/dev/.local/share/pnpm/bin:/home/dev/.local/share/pnpm:$PATH

RUN mkdir -p ~/.ssh ~/.local/share/pnpm && chmod 700 ~/.ssh \
 && ssh-keygen -q -t ed25519 -N '' -f ~/.ssh/id_ed25519 \
 && cp ~/.ssh/id_ed25519.pub ~/.ssh/authorized_keys \
 && printf 'Host buildbox\n  User dev\n  StrictHostKeyChecking accept-new\n' > ~/.ssh/config \
 && chmod 600 ~/.ssh/config ~/.ssh/authorized_keys \
 && git config --global user.name 'Dev' \
 && git config --global user.email 'dev@example.com' \
 && git config --global init.defaultBranch main \
 && printf 'export PNPM_HOME=%s\nexport PATH="$PNPM_HOME/bin:$PNPM_HOME:$PATH"\n' "$PNPM_HOME" >> ~/.profile

# The project the agent is asked to run commands for. The lockfile comes from a real pnpm run, and
# the trailing whitespace the write-back task needs is added here so that no editor can strip it
# from the copy in this repository.
COPY --chown=dev:dev sample-app /home/dev/sample-app
RUN cd ~/sample-app \
 && pnpm install --lockfile-only \
 && sed -i 's/;$/;   /' src/duration.mjs \
 && git init -q && git add -A && git commit -qm 'sample app'

USER root
ENTRYPOINT ["/usr/local/bin/eval-entrypoint"]
