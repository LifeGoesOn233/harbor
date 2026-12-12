ARG BASE_IMAGE=ubuntu:24.04
FROM ${BASE_IMAGE}

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-server python3 ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/run/sshd /etc/ssh/sshd_config.d

# Set shadow password to '*' (not '!') so OpenSSH with UsePAM=yes allows pubkey login.
RUN useradd -m -s /bin/bash harbor \
    && usermod -p '*' harbor

RUN printf '%s\n' \
    'PubkeyAuthentication yes' \
    'PasswordAuthentication no' \
    'KbdInteractiveAuthentication no' \
    'PermitRootLogin no' \
    'AllowTcpForwarding yes' \
    'GatewayPorts no' \
    'X11Forwarding no' \
    > /etc/ssh/sshd_config.d/99-harbor-test.conf \
    && (grep -qE '^[[:space:]]*Subsystem[[:space:]]+sftp' /etc/ssh/sshd_config \
        || echo 'Subsystem sftp /usr/lib/openssh/sftp-server' >> /etc/ssh/sshd_config)

COPY entrypoint.sh /usr/local/bin/fake-ssh-entrypoint.sh
RUN chmod +x /usr/local/bin/fake-ssh-entrypoint.sh

EXPOSE 22
ENTRYPOINT ["/usr/local/bin/fake-ssh-entrypoint.sh"]
