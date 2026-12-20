#!/bin/bash
# Runs as root. ROLE decides which machine this container is.
set -euo pipefail

case "${ROLE:-laptop}" in
  buildbox)
    # The remote starts with the toolchain and nothing else: bica creates its own workspace there.
    rm -rf /home/dev/sample-app
    install -m 755 /opt/eval/boxfmt /usr/local/bin/boxfmt
    if [ "${REMOTE_KIND:-friendly}" = bash-only ]; then
      # A stock Debian or Ubuntu server: no zsh.
      while z="$(command -v zsh)"; do rm -f "$z"; done
      sed -i '/zsh/d' /etc/shells
    fi
    exec /usr/sbin/sshd -D -e
    ;;
  laptop)
    # Listening, as a developer machine with remote login switched on would be. Only a --manual run
    # publishes the port; that is how a desktop agent gets in.
    /usr/sbin/sshd
    exec sleep infinity
    ;;
  *)
    echo "unknown ROLE: ${ROLE}" >&2
    exit 64
    ;;
esac
