FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        openssh-server \
        git \
        python3 \
        curl \
        ca-certificates \
        ripgrep \
        tmux \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/run/sshd /etc/ssh/sshd_config.d /opt/host-bin

# Create non-root developer account `harbor` with pubkey-compatible shadow lock
RUN useradd -m -s /bin/bash harbor \
    && usermod -p '*' harbor

RUN printf '%s\n' \
    'PubkeyAuthentication yes' \
    'PasswordAuthentication yes' \
    'KbdInteractiveAuthentication no' \
    'PermitRootLogin no' \
    'AllowTcpForwarding yes' \
    'GatewayPorts no' \
    'X11Forwarding no' \
    > /etc/ssh/sshd_config.d/99-harbor-dev.conf \
    && (grep -qE '^[[:space:]]*Subsystem[[:space:]]+sftp' /etc/ssh/sshd_config \
        || echo 'Subsystem sftp /usr/lib/openssh/sftp-server' >> /etc/ssh/sshd_config) \
    && echo 'harbor:harbor' | chpasswd

COPY entrypoint.sh /usr/local/bin/harbor-dev-entrypoint.sh
RUN chmod +x /usr/local/bin/harbor-dev-entrypoint.sh

EXPOSE 22 4748 8080
ENTRYPOINT ["/usr/local/bin/harbor-dev-entrypoint.sh"]
