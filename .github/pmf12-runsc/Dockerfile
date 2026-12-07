FROM node:24.22.1-bookworm@sha256:0925478b811e8890f5508ad2a75135933310effd45492696ecf7c111c8339d02
RUN apt-get update -q \
    && apt-get install -y --no-install-recommends fd-find ripgrep libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --ignore-scripts --no-audit --no-fund npm@11.19.1
COPY probe-watch.mjs probe-worker.mjs cell.sh /opt/pmf12/
WORKDIR /work
ADD --chown=node:node source.tar /work/
# ADD sets ownership on the archive contents, not the existing WORKDIR.
RUN chown node:node /work
USER node
RUN set -eu; stat -c "%A %U:%G %n" /work; \
    test -w /work || { echo 'Hosted setup: /work is not writable by node' >&2; exit 1; }; \
    mkdir -p /home/node/prep; \
    touch /home/node/prep/user.npmrc /home/node/prep/global.npmrc; \
    export CI=1 npm_config_userconfig=/home/node/prep/user.npmrc npm_config_globalconfig=/home/node/prep/global.npmrc; \
    node --version; npm --version; sha256sum package-lock.json; \
    npm ci --ignore-scripts --no-audit --no-fund; \
    for p in telemetry schema chord codemode; do npm run build --workspace "packages/$p"; done; \
    node node_modules/vitest/vitest.mjs --version
ENTRYPOINT ["/bin/bash", "/opt/pmf12/cell.sh"]
