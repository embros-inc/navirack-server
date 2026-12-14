# Tool image of the web terminal and SFTP/SSH sessions: the site's runtime (php, node, python…)
# plus a comfortable shell. Built per runtime and version by "navirack tools-build".
#   docker build --build-arg BASE=php:8.4-cli --build-arg TOOLS_USER=www-data -t navirack/tools-php:8.4 tools/
ARG BASE=debian:stable-slim
FROM ${BASE}
ARG TOOLS_USER=www-data
USER root
# zsh with completion, suggestions from history and syntax highlighting; usual site tools.
RUN set -eux; \
    if command -v apt-get >/dev/null; then \
      apt-get update; DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        zsh zsh-autosuggestions zsh-syntax-highlighting git curl rsync unzip less nano vim-tiny ca-certificates mariadb-client; \
      rm -rf /var/lib/apt/lists/*; \
    elif command -v apk >/dev/null; then \
      apk add --no-cache zsh zsh-autosuggestions zsh-syntax-highlighting git curl rsync unzip less nano vim mariadb-client; \
    fi; \
    if command -v php >/dev/null && ! command -v wp >/dev/null; then \
      curl -fsSL -o /usr/local/bin/wp https://raw.githubusercontent.com/wp-cli/builds/gh-pages/phar/wp-cli.phar && chmod +x /usr/local/bin/wp; \
      curl -fsSL -o /usr/local/bin/composer https://getcomposer.org/download/latest-stable/composer.phar && chmod +x /usr/local/bin/composer; \
    fi
# The runtime images of the python, go and java packs run as "app": create it when the base lacks it.
RUN id "${TOOLS_USER}" >/dev/null 2>&1 || useradd -m -u 10001 "${TOOLS_USER}" 2>/dev/null || adduser -D -u 10001 "${TOOLS_USER}"
COPY zshrc /etc/zsh/zshrc.navirack
RUN set -eux; mkdir -p /etc/zsh; cat /etc/zsh/zshrc.navirack >> /etc/zsh/zshrc; \
    mkdir -p /home/navirack && chown "${TOOLS_USER}" /home/navirack
ENV SHELL=/bin/zsh HOME=/home/navirack
USER ${TOOLS_USER}
WORKDIR /workspace
CMD ["/bin/zsh", "-l"]
