FROM docker.io/nginxinc/nginx-unprivileged:1.31.7-alpine-slim@sha256:a8cb0f33d51fa107c96fd2bd3a71aaf564ec131e9d2bdf8700944f0ed8b170d7 AS split
USER root
COPY dist/ /dist/
RUN set -eu; cd /dist; \
    move() { n=$1; shift; for p in "$@"; do [ -e "$p" ] || continue; mkdir -p "/layers/$n/$(dirname "$p")"; mv "$p" "/layers/$n/$p"; done; }; \
    move 1 originals */originals; move 2 _astro; move 3 og; move 4 */devto; move 5 pagefind; \
    mkdir -p /layers/1 /layers/2 /layers/3 /layers/4 /layers/5 /layers/6; \
    cp -a . /layers/6/; \
    find /layers -exec touch -h -d '1970-01-01 00:00:00' {} +

FROM docker.io/nginxinc/nginx-unprivileged:1.31.7-alpine-slim@sha256:a8cb0f33d51fa107c96fd2bd3a71aaf564ec131e9d2bdf8700944f0ed8b170d7
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --link --from=split /layers/1/ /usr/share/nginx/html/
COPY --link --from=split /layers/2/ /usr/share/nginx/html/
COPY --link --from=split /layers/3/ /usr/share/nginx/html/
COPY --link --from=split /layers/4/ /usr/share/nginx/html/
COPY --link --from=split /layers/5/ /usr/share/nginx/html/
COPY --link --from=split /layers/6/ /usr/share/nginx/html/
EXPOSE 8080
