FROM nginx:1.30.9-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce

# Remove default http configurations and create directories
RUN apk upgrade --no-cache && apk add --no-cache openssl \
    && rm -rf /etc/nginx/conf.d/* && mkdir -p /etc/nginx/stream.d /crt

# Use custom nginx.conf with stream block
COPY nginx.conf /etc/nginx/nginx.conf
COPY stream.conf /etc/nginx/stream.d/stream.conf
COPY --chmod=0755 verify-media-certificate.sh /docker-entrypoint.d/40-verify-media-certificate.sh
COPY tests/test-media-certificate.sh /tmp/test-media-certificate.sh
RUN sh /tmp/test-media-certificate.sh && rm /tmp/test-media-certificate.sh

EXPOSE 8443

CMD ["nginx", "-g", "daemon off;"]
