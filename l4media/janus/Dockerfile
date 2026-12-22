## Janus v1.4.7, pinned source and matching checksum.
FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747 AS builder
RUN apt-get update && apt-get -y upgrade && apt-get install -y --no-install-recommends \
    ca-certificates curl build-essential autoconf automake libtool pkg-config \
    libglib2.0-dev libjansson-dev libconfig-dev libnice-dev libssl-dev \
    libsrtp2-dev libusrsctp-dev libmicrohttpd-dev libwebsockets-dev libcurl4-openssl-dev \
    libogg-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl --fail --location --retry 3 \
      https://codeload.github.com/meetecho/janus-gateway/tar.gz/48798c2b77e148ae5de7cbc1f7b3aa7506954890 \
      -o janus-source.tar.gz \
    && echo 'b7e7d3072c5a513439fea13b9a32e3c4b6065f2f527946dafc1d29d429c21198  janus-source.tar.gz' | sha256sum -c - \
    && mkdir source && tar -xzf janus-source.tar.gz --strip-components=1 -C source
WORKDIR /build/source
COPY video-rtp.patch /build/
RUN patch --fuzz=0 -p1 < /build/video-rtp.patch \
    && ./autogen.sh && ./configure --prefix=/usr/local \
      --disable-docs --disable-all-plugins --enable-plugin-streaming \
      --disable-all-transports --enable-rest --enable-websockets \
      --disable-all-handlers --disable-all-loggers --enable-data-channels \
      --enable-libsrtp2 \
    && make -j2 && make install && make configs \
    && mkdir -p /usr/local/share/l4media \
    && cp COPYING /build/janus-source.tar.gz /build/video-rtp.patch /usr/local/share/l4media/

FROM debian:trixie-slim@sha256:353279db7fe205451ab3aaf24621c31ce51c344b72fc8a1e9e8003dc03833747
RUN apt-get update && apt-get -y upgrade && apt-get install -y --no-install-recommends \
    ca-certificates libglib2.0-0t64 libjansson4 libconfig11 libnice10 libssl3t64 \
    libsrtp2-1 libusrsctp2 libmicrohttpd12t64 libwebsockets19t64 libcurl4t64 libogg0 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /usr/local/ /usr/local/
RUN ldconfig
ARG SOURCE_REVISION
ARG SOURCE_ARCHIVE_SHA256
LABEL org.opencontainers.image.revision=$SOURCE_REVISION \
      io.l4desk.source-archive-sha256=$SOURCE_ARCHIVE_SHA256 \
      io.l4desk.janus-upstream-revision="48798c2b77e148ae5de7cbc1f7b3aa7506954890" \
      io.l4desk.janus-upstream-sha256="b7e7d3072c5a513439fea13b9a32e3c4b6065f2f527946dafc1d29d429c21198" \
      org.opencontainers.image.licenses="GPL-3.0-only"
COPY private-config-entrypoint.sh /usr/local/bin/l4media-private-config
RUN chmod 755 /usr/local/bin/l4media-private-config
ENTRYPOINT ["/usr/local/bin/l4media-private-config"]
CMD ["/usr/local/bin/janus", "--configs-folder=/run/l4media-janus"]
