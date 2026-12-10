FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY scripts scripts
COPY src src
COPY public public
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
# git/openssh/git-lfs for the gitbacked plugin's commits and pushes; msmtp as
# /usr/sbin/sendmail for registration and password mails (configured by /etc/msmtprc).
RUN apt-get update && apt-get install --no-install-recommends -y git git-lfs openssh-client ca-certificates msmtp-mta \
    && git lfs install --system \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/public public
COPY src src
COPY defaults defaults
RUN chmod -R a+rX /app
ENV NODE_ENV=production KUDO_ROOT=/var/www/html PORT=8080 KUDO_TRUST_PROXY=1
# www-data (uid 33) owns DokuWiki's html/ tree; its home /var/www holds .ssh for pushes.
USER www-data
EXPOSE 8080
CMD ["node", "src/server/main.ts"]
