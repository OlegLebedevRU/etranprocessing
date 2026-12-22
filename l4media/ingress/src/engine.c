/* Linux media data path. Only the epoll owner accesses routes and clients. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <stdbool.h>
#include <inttypes.h>
#include <unistd.h>
#include <errno.h>
#include <fcntl.h>
#include <time.h>
#include <signal.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include "trace.h"

#define INGRESS_PORT              9000
#define MAX_EPOLL_EVENTS          64
#define MAX_ROUTES                512
#define MAX_CLIENTS               128
#define RX_BUFFER_SIZE            (128 * 1024)   /* 128 KB buffer per client */
#define FEEDBACK_QUEUE_SIZE       (128 * 1024)
#define FEEDBACK_BATCH_LIMIT      32
#define CLIENT_IDLE_TIMEOUT_SEC   120            /* Reap clients idle for >2 min */
#define RTP_STALE_DEADLINE_SEC    10             /* Threshold for media freshness */
/* Allow ordinary frames through. Bound both datagram overhead and payload
 * during a microburst, independently for each Janus receive socket. */
#define RTP_WINDOW_US             1000
/* Leave room for three windows on a 212992-byte Janus socket.
 * Tank's 1192-byte RTP packets charged 2304 bytes each on the test host.
 * This is a burst budget, not a guarantee about kernel packet accounting. */
#define RTP_WINDOW_PACKETS        30
#define RTP_WINDOW_BYTES          (48 * 1024)
#define MAX_RTP_PAYLOAD_SIZE      65507          /* Max UDP payload */

#define L4RTP_MAGIC               "L4RT"
#define L4RTP_VERSION             0x01
#define L4RTP_FRAME_RTP           0x01
#define L4RTP_FRAME_RTCP          0x02
#define L4RTP_FRAME_KEEPALIVE     0x03

typedef struct {
    char sn[128];
    int rtp_port;
    int rtcp_port;
    struct in_addr ip;
    uint64_t deadline, minimum_camera_connection_epoch;
    uint32_t route_generation, contract_version, camera_source;
    uint64_t changed_epoch;
    uint32_t pending; /* Coalesce transitions while the Python reader is busy. */
} RouteEntry;

typedef struct {
    RouteEntry entries[MAX_ROUTES];
    int count;
} RouteTable;

typedef enum {
    STATE_PREAMBLE,
    STATE_FRAMING
} ClientState;

typedef struct {
    int fd;
    ClientState state;
    char sn[128];
    char peer_addr[64];
    uint64_t epoch;                 /* Monotonic connection epoch ID */
    uint32_t camera_route_generation;
    bool camera_route_revoked;

    /* Buffer for partial TCP frame accumulation */
    uint8_t rx_buf[RX_BUFFER_SIZE];
    size_t rx_len;
    size_t discard_prefix;          /* TCP bytes pending when a route was retired */
    size_t resume_at;               /* Cursor into rx_buf, no secondary packet queue */
    unsigned window_packets, window_bytes;
    uint64_t window_us, paused_us;
    bool fresh;
    uint64_t pace_waits, pace_total_us, pace_max_us;

    /* Destination UDP targets */
    struct sockaddr_in rtp_target;
    struct sockaddr_in rtcp_target;
    int rtp_port;
    int rtcp_port;
    int rtcp_fd;                   /* Connected per-stream Janus feedback socket */
    uint64_t rtcp_generation;       /* Never reuse epoll identity after rerouting */
    uint8_t tx_buf[FEEDBACK_QUEUE_SIZE];
    size_t tx_len;
    size_t tx_off;
    size_t tx_first_end;
    uint64_t feedback_dropped;
    uint64_t keyframe_feedback_at_ms;
    unsigned keyframe_feedback_interval_ms; /* v2 publisher only; legacy is unchanged */

    /* Metrics & Time tracking */
    uint64_t send_errors;
    Trace *trace;
    uint64_t rtp_packets;
    uint64_t rtcp_packets;
    uint64_t unrouted_packets;
    uint64_t keepalive_packets;
    uint64_t total_bytes;
    time_t connect_time;
    time_t last_activity;           /* Last byte received over transport (TCP) */
    uint64_t last_activity_monotonic_ms;
    uint64_t last_rtp_monotonic_ms;
    time_t last_rtp_time;           /* Last RTP media frame packet received (0 if none) */
    time_t last_rtcp_time;          /* Last RTCP packet received (0 if none) */
} IngressClient;

/* Global state */
static RouteTable g_routes;
static IngressClient* g_clients[MAX_CLIENTS];
static int g_client_count = 0;
static uint64_t g_next_epoch = 1;
static bool g_pacing = true;
static int g_udp_sock = -1;
static int g_epoll_fd = -1;
static uint64_t g_next_rtcp_generation = 1;
static void end_trace(IngressClient *c) {
    if (!c->trace) return;
    int off = 0;
    setsockopt(c->fd, SOL_SOCKET, SO_TIMESTAMPNS, &off, sizeof off);
    free(c->trace);
    c->trace = NULL;
}

static int set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static inline void safe_strcpy(char* dst, const char* src, size_t dst_size) {
    if (!dst || dst_size == 0) return;
    if (!src) {
        dst[0] = '\0';
        return;
    }
    size_t len = strlen(src);
    if (len >= dst_size) {
        len = dst_size - 1;
    }
    memcpy(dst, src, len);
    dst[len] = '\0';
}

static uint64_t now_ms(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts)) return UINT64_MAX;
    return (uint64_t)ts.tv_sec * 1000 + (uint64_t)ts.tv_nsec / 1000000;
}
static uint64_t now_us(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts)) return UINT64_MAX;
    return (uint64_t)ts.tv_sec * 1000000 + (uint64_t)ts.tv_nsec / 1000;
}

/* Use the batch timestamp across a read, not a clock syscall per packet.
 * Never split a datagram, even if it alone exceeds the byte limit. */
static bool admit_rtp(IngressClient *c, size_t bytes, uint64_t us) {
    if (us - c->window_us >= RTP_WINDOW_US) {
        c->window_us = us;
        c->window_packets = c->window_bytes = 0;
    }
    if (c->window_packets && (c->window_packets >= RTP_WINDOW_PACKETS ||
                              c->window_bytes + bytes > RTP_WINDOW_BYTES)) return false;
    c->window_packets++;
    c->window_bytes += bytes;
    return true;
}

/* Epoch/generation tags avoid stale events referring to freed clients or reused fds. */
static IngressClient* find_event_client(uint64_t tag) {
    for (int i = 0; i < g_client_count; i++) {
        IngressClient* c = g_clients[i];
        if (((tag & 3) == 2 && c->epoch == (tag >> 2)) ||
            ((tag & 3) == 3 && c->rtcp_fd >= 0 && c->rtcp_generation == (tag >> 2))) return c;
    }
    return NULL;
}

static bool update_feedback_interest(IngressClient* c) {
    struct epoll_event ev = {0};
    ev.events = EPOLLRDHUP | EPOLLERR;
    if (!c->paused_us) ev.events |= EPOLLIN;
    if (c->tx_len > c->tx_off) ev.events |= EPOLLOUT;
    ev.data.u64 = (c->epoch << 2) | 2;
    return epoll_ctl(g_epoll_fd, EPOLL_CTL_MOD, c->fd, &ev) == 0;
}

static void reset_feedback(IngressClient* c) {
    c->keyframe_feedback_at_ms = 0;
    c->keyframe_feedback_interval_ms = 0;
    if (c->rtcp_fd >= 0) {
        epoll_ctl(g_epoll_fd, EPOLL_CTL_DEL, c->rtcp_fd, NULL);
        close(c->rtcp_fd);
        c->rtcp_fd = -1;
    }
    /* Finish an already-started frame; dropping its tail would corrupt TCP framing.
     * All untouched frames are discarded on route change/stop. */
    if (c->tx_off && c->tx_off < c->tx_first_end) {
        c->tx_len = c->tx_first_end;
    } else {
        c->tx_len = c->tx_off = c->tx_first_end = 0;
    }
    if (g_epoll_fd >= 0) update_feedback_interest(c);
}

static bool ensure_rtcp_socket(IngressClient* c) {
    if (c->rtcp_fd >= 0) return true;
    if (c->rtcp_port <= 0) return false;
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) return false;
    /* connect filters feedback to the configured Janus IP and RTCP port. */
    if (connect(fd, (struct sockaddr*)&c->rtcp_target, sizeof(c->rtcp_target)) < 0) {
        close(fd);
        return false;
    }
    struct epoll_event ev = {0};
    c->rtcp_generation = g_next_rtcp_generation++;
    ev.events = EPOLLIN;
    ev.data.u64 = (c->rtcp_generation << 2) | 3;
    if (epoll_ctl(g_epoll_fd, EPOLL_CTL_ADD, fd, &ev) < 0) {
        close(fd);
        return false;
    }
    c->rtcp_fd = fd;
    return true;
}

static bool valid_rtcp(const uint8_t* data, size_t len) {
    size_t off = 0;
    while (off < len) {
        if (len - off < 4 || (data[off] >> 6) != 2 || data[off + 1] < 192 || data[off + 1] > 223) return false;
        size_t bytes = ((((size_t)data[off + 2] << 8) | data[off + 3]) + 1) * 4;
        if (bytes > len - off) return false;
        if (data[off] & 0x20) {
            uint8_t padding = data[off + bytes - 1];
            if (off + bytes != len || !padding || padding > bytes - 4) return false;
        }
        off += bytes;
    }
    return len >= 4;
}

static bool camera_connection_current(IngressClient *c);

static bool flush_feedback(IngressClient* c) {
    if (!camera_connection_current(c))
        return false;
    while (c->tx_off < c->tx_len) {
        if (!c->tx_first_end) {
            c->tx_first_end = c->tx_off + 4 + (((size_t)c->tx_buf[c->tx_off + 2] << 8) | c->tx_buf[c->tx_off + 3]);
        }
        ssize_t n = send(c->fd, c->tx_buf + c->tx_off, c->tx_first_end - c->tx_off, MSG_NOSIGNAL);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            return false;
        }
        if (!n) return false;
        c->tx_off += (size_t)n;
        if (c->tx_off == c->tx_first_end) c->tx_first_end = 0;
    }
    if (c->tx_off == c->tx_len) c->tx_len = c->tx_off = c->tx_first_end = 0;
    return update_feedback_interest(c);
}

static size_t coalesce_feedback(IngressClient* c, uint8_t* packet, size_t length, uint64_t now_ms) {
    if (!c->keyframe_feedback_interval_ms) return length;
    size_t read_at = 0, written = 0;
    while (read_at < length) {
        size_t bytes = ((((size_t)packet[read_at + 2] << 8) | packet[read_at + 3]) + 1) * 4;
        unsigned fmt = packet[read_at] & 31;
        bool keyframe = packet[read_at + 1] == 206 && (fmt == 1 || fmt == 4);
        bool limited = keyframe && c->keyframe_feedback_at_ms &&
            now_ms - c->keyframe_feedback_at_ms < c->keyframe_feedback_interval_ms;
        if (!limited) {
            memmove(packet + written, packet + read_at, bytes); written += bytes;
            if (keyframe) c->keyframe_feedback_at_ms = now_ms;
        } else c->feedback_dropped++;
        read_at += bytes;
    }
    return written;
}

static bool receive_feedback(IngressClient* c) {
    if (!camera_connection_current(c))
        return false;
    uint8_t packet[MAX_RTP_PAYLOAD_SIZE];
    for (int i = 0; i < FEEDBACK_BATCH_LIMIT; i++) {
        ssize_t n = recv(c->rtcp_fd, packet, sizeof(packet), MSG_TRUNC);
        if (n < 0) {
            if (errno == EINTR) { i--; continue; }
            /* UDP ICMP errors do not terminate the media TCP connection. */
            break;
        }
        if ((size_t)n > sizeof(packet) || !valid_rtcp(packet, (size_t)n)) continue;
        if (sizeof(c->tx_buf) - c->tx_len < (size_t)n + 4) {
            c->feedback_dropped++;
            continue;
        }
        struct timespec clock_now; clock_gettime(CLOCK_MONOTONIC, &clock_now);
        n = (ssize_t)coalesce_feedback(c, packet, (size_t)n,
            (uint64_t)clock_now.tv_sec * 1000 + (uint64_t)clock_now.tv_nsec / 1000000);
        if (!n) continue;
        uint8_t* out = c->tx_buf + c->tx_len;
        out[0] = L4RTP_FRAME_RTCP;
        out[1] = 0;
        out[2] = (uint8_t)((size_t)n >> 8);
        out[3] = (uint8_t)n;
        memcpy(out + 4, packet, (size_t)n);
        c->tx_len += (size_t)n + 4;
    }
    return flush_feedback(c);
}

/* Dynamically update active streaming client target sockets */
static int update_client_targets_for_sn(const char* sn, int rtp_port, int rtcp_port, struct in_addr ip) {
    int count = 0;
    for (int i = 0; i < g_client_count; i++) {
        IngressClient* c = g_clients[i];
        if (c && strcmp(c->sn, sn) == 0) {
            end_trace(c);
            /* Retain framing across desktop rebinds, never the old media.
             * A partial record belongs to the route that received its prefix. */
            if (c->state == STATE_FRAMING) {
                int pending = 0;
                if (ioctl(c->fd, FIONREAD, &pending) < 0) c->camera_route_revoked = true;
                c->discard_prefix = c->rx_len + (size_t)pending;
            }
            c->window_packets = c->window_bytes = 0;
            reset_feedback(c);
            c->last_rtp_time = c->last_rtcp_time = 0;
            c->last_rtp_monotonic_ms = 0;
            c->fresh = false;
            if (c->camera_route_generation || c->camera_route_revoked) {
                c->camera_route_revoked = true;
                c->rtp_port = 0;
                c->rtcp_port = 0;
                memset(&c->rtp_target, 0, sizeof(c->rtp_target));
                memset(&c->rtcp_target, 0, sizeof(c->rtcp_target));
                count++;
                continue;
            }
            c->rtp_port = rtp_port;
            c->rtcp_port = rtcp_port;
            memset(&c->rtp_target, 0, sizeof(c->rtp_target));
            memset(&c->rtcp_target, 0, sizeof(c->rtcp_target));
            if (rtp_port > 0) {
                c->rtp_target.sin_family = AF_INET;
                c->rtp_target.sin_addr = ip;
                c->rtp_target.sin_port = htons((uint16_t)rtp_port);
            }
            if (rtcp_port > 0) {
                c->rtcp_target.sin_family = AF_INET;
                c->rtcp_target.sin_addr = ip;
                c->rtcp_target.sin_port = htons((uint16_t)rtcp_port);
            }
            count++;
            printf("[INGRESS] Dynamically updated target for active client %s (SN: %s) -> RTP:%d RTCP:%d\n",
                   c->peer_addr, c->sn, rtp_port, rtcp_port);
        }
    }
    return count;
}

static RouteEntry* find_route(const char *sn) {
    for (int i=0; i<g_routes.count; ++i)
        if (!strcmp(sn, g_routes.entries[i].sn)) return &g_routes.entries[i];
    return NULL;
}
static int drop(RouteEntry *r) {
    int count = update_client_targets_for_sn(r->sn, 0, 0, r->ip);
    *r = g_routes.entries[--g_routes.count];
    return count;
}
enum { MEDIA_LIVE=1, MEDIA_STALE, MEDIA_DISCONNECTED };
typedef struct {
    uint64_t epoch;
    uint32_t generation, state;
    char sn[128];
} MediaEvent;
_Static_assert(sizeof(MediaEvent)==144, "media event ABI");

static bool g_pending;
static void transition(IngressClient *c, uint32_t state) {
    RouteEntry *r = find_route(c->sn);
    if (!r || !c->rtp_port || r->rtp_port != c->rtp_port) return;
    r->changed_epoch = c->epoch;
    r->pending = state;
    g_pending = true;
}

/* Same monotonic cutoff for snapshots and events. RTCP and TCP activity do
 * not refresh it. The regular epoll pass already visits each connection. */
static uint64_t fresh_until(const IngressClient *c) {
    return c->last_rtp_monotonic_ms ? c->last_rtp_monotonic_ms + RTP_STALE_DEADLINE_SEC * 1000 : 0;
}
static void check_freshness(IngressClient *c, uint64_t now) {
    if (!c->rtp_port || !c->last_rtp_monotonic_ms) return;
    bool live = now <= fresh_until(c);
    if (live != c->fresh) {
        c->fresh = live;
        transition(c, live ? MEDIA_LIVE : MEDIA_STALE);
    }
}

static bool flush_events(int fd) {
    for (int i=0; i<g_routes.count; ++i) {
        RouteEntry *r = &g_routes.entries[i];
        if (!r->pending) continue;
        MediaEvent ev = {.epoch=r->changed_epoch, .generation=r->route_generation, .state=r->pending};
        safe_strcpy(ev.sn, r->sn, sizeof ev.sn);
        if (send(fd, &ev, sizeof ev, MSG_DONTWAIT|MSG_NOSIGNAL) < 0)
            return errno == EAGAIN || errno == EINTR; /* retry next pass */
        r->pending = 0;
    }
    g_pending = false;
    return true;
}

static void reap(void) {
    uint64_t now = now_ms();
    for (int i=g_routes.count-1; i>=0; --i) {
        RouteEntry *r = &g_routes.entries[i];
        if (r->deadline && now >= r->deadline) drop(r);
    }
}
static bool camera_connection_current(IngressClient *c) {
    if (c->camera_route_revoked) return false;
    if (!c->rtp_port && !c->rtcp_port) return true;
    RouteEntry *r = find_route(c->sn);
    return r && (!r->deadline || now_ms() < r->deadline) &&
           (!r->camera_source || (c->camera_route_generation == r->route_generation &&
                                    c->epoch >= r->minimum_camera_connection_epoch));
}
/* Socket Listeners */
static int create_tcp_listener(int port) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        perror("[INGRESS] socket(TCP) failed");
        return -1;
    }

    int opt = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &opt, sizeof(opt));

    struct sockaddr_in sin;
    memset(&sin, 0, sizeof(sin));
    sin.sin_family = AF_INET;
    sin.sin_addr.s_addr = INADDR_ANY;
    sin.sin_port = htons((uint16_t)port);

    if (bind(fd, (struct sockaddr*)&sin, sizeof(sin)) < 0) {
        fprintf(stderr, "[INGRESS] bind(port %d) failed: %s\n", port, strerror(errno));
        close(fd);
        return -1;
    }

    if (listen(fd, 64) < 0) {
        fprintf(stderr, "[INGRESS] listen(port %d) failed: %s\n", port, strerror(errno));
        close(fd);
        return -1;
    }

    return fd;
}

static int create_udp_socket(void) {
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        perror("[INGRESS] socket(UDP) failed");
        return -1;
    }

    /* 1MB send buffer for UDP packets */
    int sndbuf = 1024 * 1024;
    setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, sizeof(sndbuf));
    return fd;
}

/* Ingress Client Handling */
static IngressClient* add_ingress_client(int epoll_fd, int client_fd, const char* peer_ip, int peer_port) {
    if (!g_next_epoch || g_next_epoch > (UINT64_MAX >> 2)) {
        close(client_fd);
        return NULL;
    }
    if (g_client_count >= MAX_CLIENTS) {
        fprintf(stderr, "[INGRESS] Max clients (%d) reached, rejecting %s:%d\n", MAX_CLIENTS, peer_ip, peer_port);
        close(client_fd);
        return NULL;
    }

    IngressClient* c = (IngressClient*)calloc(1, sizeof(IngressClient));
    if (!c) {
        close(client_fd);
        return NULL;
    }

    c->fd = client_fd;
    c->rtcp_fd = -1;
    c->state = STATE_PREAMBLE;
    c->epoch = g_next_epoch++;
    snprintf(c->peer_addr, sizeof(c->peer_addr), "%s:%d", peer_ip, peer_port);
    c->connect_time = time(NULL);
    c->last_activity = c->connect_time;
    c->last_activity_monotonic_ms = now_ms();
    c->last_rtp_time = 0;
    c->last_rtcp_time = 0;

    /* Socket performance options */
    int flag = 1;
    setsockopt(client_fd, IPPROTO_TCP, TCP_NODELAY, &flag, sizeof(flag));
    if (set_nonblocking(client_fd)) {
        free(c);
        close(client_fd);
        return NULL;
    }

    struct epoll_event ev;
    memset(&ev, 0, sizeof(ev));
    ev.events = EPOLLIN | EPOLLRDHUP | EPOLLERR;
    ev.data.u64 = (c->epoch << 2) | 2;

    if (epoll_ctl(epoll_fd, EPOLL_CTL_ADD, client_fd, &ev) < 0) {
        perror("[INGRESS] epoll_ctl ADD client failed");
        free(c);
        close(client_fd);
        return NULL;
    }

    g_clients[g_client_count++] = c;
    printf("[INGRESS] Connection accepted from %s (epoch #%" PRIu64 ", active: %d)\n",
           c->peer_addr, c->epoch, g_client_count);
    return c;
}

static void remove_ingress_client(int epoll_fd, IngressClient* c) {
    if (!c) return;

    if (c->rtp_port) transition(c, MEDIA_DISCONNECTED);
    time_t duration = time(NULL) - c->connect_time;
    printf("[INGRESS] Disconnected %s (SN: '%s', epoch #%" PRIu64 ", duration: %lds, RTP: %" PRIu64 " pkts, RTCP: %" PRIu64 " pkts, Total: %" PRIu64 " bytes)\n",
           c->peer_addr, c->sn[0] ? c->sn : "unknown", c->epoch, (long)duration,
           c->rtp_packets, c->rtcp_packets, c->total_bytes);

    reset_feedback(c);
    end_trace(c);
    epoll_ctl(epoll_fd, EPOLL_CTL_DEL, c->fd, NULL);
    close(c->fd);

    for (int i = 0; i < g_client_count; i++) {
        if (g_clients[i] == c) {
            for (int j = i; j < g_client_count - 1; j++) {
                g_clients[j] = g_clients[j + 1];
            }
            g_clients[g_client_count - 1] = NULL;
            g_client_count--;
            break;
        }
    }
    free(c);
}

/* Process incoming bytes on Ingress client */
static void process_ingress_data(int epoll_fd, IngressClient* c) {
    if (!camera_connection_current(c)) {
        remove_ingress_client(epoll_fd, c);
        return;
    }
    bool resume = c->paused_us != 0;
    if (resume) {
        uint64_t waited = now_us() - c->paused_us;
        if (waited < RTP_WINDOW_US) return;
        c->pace_total_us += waited;
        if (waited > c->pace_max_us) c->pace_max_us = waited;
        c->paused_us = 0;
    }
    for (int batch=0; batch<4; ++batch) {
        if (!resume) {
            if (c->rx_len >= sizeof(c->rx_buf)) {
                fprintf(stderr, "[INGRESS] Buffer overflow from %s, disconnecting\n", c->peer_addr);
                remove_ingress_client(epoll_fd, c);
                return;
            }

            size_t space = sizeof(c->rx_buf) - c->rx_len;
            uint8_t *dst = c->rx_buf + c->rx_len;
            ssize_t n = c->trace ? trace_recv(c->trace, c->fd, dst, space) : recv(c->fd, dst, space, 0);
            if (n < 0) {
                if (errno == EAGAIN || errno == EWOULDBLOCK) {
                    break; /* All data currently read */
                }
                fprintf(stderr, "[INGRESS] recv error from %s: %s\n", c->peer_addr, strerror(errno));
                remove_ingress_client(epoll_fd, c);
                return;
            }
            if (n == 0) {
                /* Client disconnected */
                remove_ingress_client(epoll_fd, c);
                return;
            }

            c->rx_len += (size_t)n;
            c->last_activity = time(NULL);
            c->last_activity_monotonic_ms = now_ms();
        }

        /* Parse state machine: PREAMBLE */
        if (c->state == STATE_PREAMBLE) {
            /* Preamble header: "L4RT" (4) + ver (1) + flags (1) + sn_len (2) = 8 bytes */
            if (c->rx_len < 8) {
                continue;
            }

            const bool desktop = c->rx_buf[4] == 2 && c->rx_buf[5] == 1;
            if (memcmp(c->rx_buf, L4RTP_MAGIC, 4) != 0 ||
                (!desktop && c->rx_buf[4] != L4RTP_VERSION)) {
                fprintf(stderr, "[INGRESS] Invalid preamble magic/version from %s (magic: %.4s, ver: 0x%02x)\n",
                        c->peer_addr, (char*)c->rx_buf, c->rx_buf[4]);
                remove_ingress_client(epoll_fd, c);
                return;
            }

            uint16_t sn_len = ((uint16_t)c->rx_buf[6] << 8) | (uint16_t)c->rx_buf[7];
            if (sn_len == 0 || sn_len > 127) {
                fprintf(stderr, "[INGRESS] Invalid SN length %u from %s\n", sn_len, c->peer_addr);
                remove_ingress_client(epoll_fd, c);
                return;
            }

            if (c->rx_len < (size_t)(8 + sn_len)) {
                /* Need more data for full SN */
                continue;
            }

            static const char suffix[] = ":desktop";
            const size_t extra = sizeof(suffix) - 1;
            if (memchr(c->rx_buf + 8, 0, sn_len) ||
                (sn_len >= extra && !memcmp(c->rx_buf + 8 + sn_len - extra, suffix, extra)) ||
                (desktop && sn_len + extra >= sizeof(c->sn))) {
                remove_ingress_client(epoll_fd, c);
                return;
            }
            memcpy(c->sn, c->rx_buf + 8, sn_len);
            c->sn[sn_len] = '\0';
            if (desktop) memcpy(c->sn + sn_len, suffix, sizeof(suffix));

            /* Reject pre-prepare sockets before they can displace the current
             * same-SN publisher with a delayed preamble. */
            const RouteEntry *route = find_route(c->sn);
            if ((desktop && (!route || route->contract_version != 3 || route->camera_source)) ||
                (route && route->camera_source && c->epoch < route->minimum_camera_connection_epoch)) {
                remove_ingress_client(epoll_fd, c);
                return;
            }

            /* Close any existing active connection with the same SN */
            for (int i = 0; i < g_client_count; i++) {
                IngressClient* old_c = g_clients[i];
                if (old_c && old_c != c && strcmp(old_c->sn, c->sn) == 0) {
                    printf("[INGRESS] Closing duplicate/stale session for SN '%s' (epoch #%" PRIu64 ") from %s (new connection from %s, epoch #%" PRIu64 ")\n",
                           c->sn, old_c->epoch, old_c->peer_addr, c->peer_addr, c->epoch);
                    remove_ingress_client(epoll_fd, old_c);
                    break;
                }
            }

            /* Route lookup */
            c->keyframe_feedback_interval_ms = route && route->contract_version >= 2 ? 500 : 0;
            if (route && route->camera_source) c->camera_route_generation = route->route_generation;
            if (route) {
                c->rtp_port = route->rtp_port;
                c->rtcp_port = route->rtcp_port;

                memset(&c->rtp_target, 0, sizeof(c->rtp_target));
                c->rtp_target.sin_family = AF_INET;
                c->rtp_target.sin_addr = route->ip;
                c->rtp_target.sin_port = htons((uint16_t)route->rtp_port);

                memset(&c->rtcp_target, 0, sizeof(c->rtcp_target));
                c->rtcp_target.sin_family = AF_INET;
                c->rtcp_target.sin_addr = route->ip;
                c->rtcp_target.sin_port = htons((uint16_t)route->rtcp_port);

                printf("[INGRESS] Preamble OK: SN=%s from %s -> routing to RTP:%d RTCP:%d\n",
                       c->sn, c->peer_addr, c->rtp_port, c->rtcp_port);
            } else {
                c->rtp_port = 0;
                c->rtcp_port = 0;
                memset(&c->rtp_target, 0, sizeof(c->rtp_target));
                memset(&c->rtcp_target, 0, sizeof(c->rtcp_target));
                printf("[INGRESS] Preamble OK: SN=%s from %s (no route configured; waiting for dynamic route)\n",
                       c->sn, c->peer_addr);
            }

            /* Shift buffer past preamble */
            size_t preamble_total = 8 + sn_len;
            memmove(c->rx_buf, c->rx_buf + preamble_total, c->rx_len - preamble_total);
            c->rx_len -= preamble_total;
            c->state = STATE_FRAMING;
        }

        /* Parse state machine: FRAMING (Batch processing) */
        if (c->state == STATE_FRAMING) {
            size_t off = c->resume_at;
            c->resume_at = 0;
            uint64_t us = g_pacing ? now_us() : 0;
            while (c->rx_len - off >= 4) {
                uint8_t type = c->rx_buf[off];
                uint16_t payload_len = ((uint16_t)c->rx_buf[off + 2] << 8) | (uint16_t)c->rx_buf[off + 3];

                if (payload_len > MAX_RTP_PAYLOAD_SIZE) {
                    fprintf(stderr, "[INGRESS] Frame payload length %u exceeds max %d from %s (SN: %s) — disconnecting\n",
                            payload_len, MAX_RTP_PAYLOAD_SIZE, c->peer_addr, c->sn);
                    remove_ingress_client(epoll_fd, c);
                    return;
                }

                size_t frame_total = 4 + payload_len;
                if (c->rx_len - off < frame_total) {
                    /* Incomplete frame, wait for more data */
                    break;
                }

                if (off < c->discard_prefix) {
                    if (type == L4RTP_FRAME_RTP || type == L4RTP_FRAME_RTCP) ++c->unrouted_packets;
                    off += frame_total;
                    continue;
                }
                const uint8_t* payload = c->rx_buf + off + 4;
                if (!camera_connection_current(c)) {
                    remove_ingress_client(epoll_fd, c);
                    return;
                }
                if (type == L4RTP_FRAME_RTP || type == L4RTP_FRAME_RTCP) {
                    bool rtp = type == L4RTP_FRAME_RTP;
                    if ((rtp ? c->rtp_port : c->rtcp_port) <= 0) {
                        ++c->unrouted_packets;
                    } else if (rtp && g_pacing && !admit_rtp(c, payload_len, us)) {
                        c->paused_us = now_us();
                        c->resume_at = off;
                        ++c->pace_waits;
                        if (!resume && !update_feedback_interest(c)) remove_ingress_client(epoll_fd, c);
                        return;
                    } else {
                        ssize_t sent = rtp
                            ? sendto(g_udp_sock, payload, payload_len, MSG_DONTWAIT,
                                     (struct sockaddr*)&c->rtp_target, sizeof(c->rtp_target))
                            : (ensure_rtcp_socket(c) ? send(c->rtcp_fd, payload, payload_len, MSG_DONTWAIT) : -1);
                        if (rtp && c->trace)
                            trace_rtp(c->trace, payload, payload_len, sent != (ssize_t)payload_len);
                        if (sent != (ssize_t)payload_len) ++c->send_errors;
                        else {
                            c->total_bytes += payload_len;
                            if (rtp) {
                                ++c->rtp_packets;
                                c->last_rtp_time = time(NULL);
                                c->last_rtp_monotonic_ms = now_ms();
                            } else {
                                ++c->rtcp_packets;
                                c->last_rtcp_time = time(NULL);
                            }
                        }
                    }
                } else if (type == L4RTP_FRAME_KEEPALIVE) {
                    c->keepalive_packets++;
                } else {
                    remove_ingress_client(epoll_fd, c);
                    return;
                }

                off += frame_total;
            }

            if (off > 0) {
                if (c->rx_len > off) {
                    memmove(c->rx_buf, c->rx_buf + off, c->rx_len - off);
                }
                c->rx_len -= off;
                c->discard_prefix = off < c->discard_prefix ? c->discard_prefix - off : 0;
            }
            if (c->trace && c->rx_len) c->trace->report.partial++;
            if (resume) {
                if (!update_feedback_interest(c)) remove_ingress_client(epoll_fd, c);
                return;
            }
        }
    }
}

/* Private SOCK_SEQPACKET pair. The Python side has at most one outstanding
 * request. No Python objects, blocking control IO or callbacks in this loop. */
typedef struct {
    uint64_t deadline;
    uint32_t op, generation, version, camera, rtp, rtcp;
    struct in_addr ip;
    char sn[128];
    uint32_t reserved;
} Command;
typedef struct {
    char sn[128], peer[64];
    uint64_t epoch, rtp, rtcp, packets, reports, unrouted, keepalives, bytes,
             connected, activity, last_rtp, last_rtcp, errors, dropped, last_ms,
             pace_waits, pace_total_us, pace_max_us, pace_pending, generation, fresh_until;
} Snapshot;
_Static_assert(sizeof(Command)==168 && sizeof(Snapshot)==360, "engine ABI");

static int change(const Command *cmd) {
    RouteEntry *r = find_route(cmd->sn);
    if (!cmd->sn[0] || cmd->sn[127] || (r && r->route_generation != cmd->generation))
        return -1;
    if (cmd->op == 2) return r ? drop(r) : 0;
    if (!cmd->generation || cmd->deadline <= now_ms())
        return -1;
    if (cmd->op == 3) {
        if (!r || !cmd->generation || r->deadline <= now_ms()) return -1;
        r->deadline = cmd->deadline;
        return 0;
    }
    if (cmd->op != 1 || !cmd->rtp || cmd->rtp>65535 || cmd->rtcp>65535 ||
        (!r && g_routes.count == MAX_ROUTES)) return -1;
    if (!r) r = &g_routes.entries[g_routes.count++];
    *r = (RouteEntry){.rtp_port=cmd->rtp, .rtcp_port=cmd->rtcp, .ip=cmd->ip,
        .route_generation=cmd->generation, .contract_version=cmd->version,
        .camera_source=cmd->camera, .minimum_camera_connection_epoch=g_next_epoch,
        .deadline=cmd->deadline};
    safe_strcpy(r->sn, cmd->sn, sizeof(r->sn));
    int updated = update_client_targets_for_sn(r->sn, r->rtp_port, r->rtcp_port, r->ip);
    for (int i=0; i<g_client_count; i++) {
        IngressClient *c = g_clients[i];
        if (strcmp(c->sn, r->sn)) continue;
        if (r->camera_source) c->camera_route_revoked = true;
        if (cmd->version >= 2) c->keyframe_feedback_interval_ms = 500;
    }
    return updated;
}
/* For trace operations the first uint64 is the connection epoch, not a TTL.
 * The existing request lock serializes reads with all owner mutations. */
static bool trace_control(int fd, const Command *cmd) {
    IngressClient *c = NULL;
    int count = 0;
    uint64_t now = now_ms();
    for (int i=0; i<g_client_count; i++) {
        IngressClient *it = g_clients[i];
        if (it->trace && now >= it->trace->report.until_ms) end_trace(it);
        if (it->trace) count++;
        if (it->epoch == cmd->deadline && it->rtp_port && camera_connection_current(it)) c = it;
    }
    int32_t result = c ? 0 : -1;
    if (c && cmd->op == 6) end_trace(c);
    if (c && cmd->op == 5) {
        if (!cmd->version || cmd->version > 300 || c->trace || count >= TRACE_LIMIT) result = -2;
        else if (!(c->trace = calloc(1, sizeof(Trace)))) result = -2;
        else {
            c->trace->report.until_ms = now + (uint64_t)cmd->version * 1000;
            c->trace->report.feedback_base = c->feedback_dropped;
            int on = 1;
            setsockopt(c->fd, SOL_SOCKET, SO_TIMESTAMPNS, &on, sizeof on);
        }
    }
    if (!result && c->trace && cmd->op == 4) {
        TraceReport *r = &c->trace->report;
        uint64_t drops = c->feedback_dropped - r->feedback_base;
        size_t n = r->frames < TRACE_FRAMES ? r->frames : TRACE_FRAMES;
        result = 1;
        struct iovec vec[] = {{&result, sizeof result}, {r, sizeof(*r)-sizeof(r->ring)-sizeof drops},
                              {&drops,sizeof drops}, {r->ring, n*sizeof(TraceFrame)}};
        struct msghdr msg = {.msg_iov=vec, .msg_iovlen=4};
        return sendmsg(fd,&msg,MSG_DONTWAIT|MSG_NOSIGNAL) >= 0;
    }
    return send(fd,&result,sizeof result,MSG_DONTWAIT|MSG_NOSIGNAL) >= 0;
}

static bool control(int fd) {
    Command cmd;
    if (recv(fd, &cmd, sizeof cmd, MSG_DONTWAIT) != sizeof cmd || cmd.sn[127]) return false;
    reap();
    if (cmd.op >= 4 && cmd.op <= 6) return trace_control(fd, &cmd);
    int32_t result = 0;
    Snapshot rows[MAX_CLIENTS];
    if (cmd.op == 0) {
        for (int i=0; i<g_client_count; i++) {
            IngressClient *c = g_clients[i];
            if (cmd.sn[0] && strcmp(cmd.sn,c->sn)) continue;
            RouteEntry *r = c->rtp_port ? find_route(c->sn) : NULL;
            Snapshot *s = &rows[result++];
            *s = (Snapshot){.epoch=c->epoch, .rtp=c->rtp_port, .rtcp=c->rtcp_port,
                .packets=c->rtp_packets, .reports=c->rtcp_packets, .unrouted=c->unrouted_packets,
                .keepalives=c->keepalive_packets, .bytes=c->total_bytes, .connected=c->connect_time,
                .activity=c->last_activity, .last_rtp=c->last_rtp_time, .last_rtcp=c->last_rtcp_time,
                .errors=c->send_errors, .dropped=c->feedback_dropped, .last_ms=c->last_rtp_monotonic_ms,
                .pace_waits=c->pace_waits, .pace_total_us=c->pace_total_us, .pace_max_us=c->pace_max_us,
                .pace_pending=c->paused_us ? c->rx_len-c->resume_at : 0,
                .generation=r ? r->route_generation : 0, .fresh_until=fresh_until(c)};
            safe_strcpy(s->sn,c->sn,sizeof s->sn);
            safe_strcpy(s->peer,c->peer_addr,sizeof s->peer);
        }
    } else result = change(&cmd);
    struct iovec vec[] = {{&result,sizeof result},{rows,cmd.op ? 0 : (size_t)result*sizeof *rows}};
    struct msghdr msg = {.msg_iov=vec, .msg_iovlen=2};
    return sendmsg(fd,&msg,MSG_DONTWAIT|MSG_NOSIGNAL) >= 0;
}

int media_run(int fd, int port, int notify_fd) {
    int ingress_listen_fd = create_tcp_listener(port);
    int epoll_fd = g_epoll_fd = epoll_create1(EPOLL_CLOEXEC);
    g_udp_sock = create_udp_socket();
    int rc = -1;
    if (ingress_listen_fd<0 || epoll_fd<0 || g_udp_sock<0) goto end;
    struct epoll_event ev = {.events=EPOLLIN};
    if (epoll_ctl(epoll_fd,EPOLL_CTL_ADD,ingress_listen_fd,&ev)) goto end;
    ev.data.u64 = 1;
    if (epoll_ctl(epoll_fd,EPOLL_CTL_ADD,fd,&ev)) goto end;
    const char *pacing = getenv("L4MEDIA_RTP_PACING");
    g_pacing = !pacing || strcmp(pacing, "0") != 0;
    struct epoll_event events[MAX_EPOLL_EVENTS];
    int timeout = 100;
    for (;;) {
        int n_events = epoll_wait(epoll_fd,events,MAX_EPOLL_EVENTS,timeout);
        if (n_events<0) {
            if (errno==EINTR) continue;
            goto end;
        }
        reap();
        for (int i = 0; i < n_events; i++) {
            if (events[i].data.u64 == 0) {
                /* Accept incoming ingress connection */
                for (int accepted=0; accepted<16; accepted++) {
                    struct sockaddr_in peer;
                    socklen_t peer_len = sizeof(peer);
                    int client_fd = accept(ingress_listen_fd, (struct sockaddr*)&peer, &peer_len);
                    if (client_fd < 0) {
                        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
                        perror("[INGRESS] accept failed");
                        break;
                    }
                    char peer_ip[INET_ADDRSTRLEN];
                    inet_ntop(AF_INET, &peer.sin_addr, peer_ip, sizeof(peer_ip));
                    add_ingress_client(epoll_fd, client_fd, peer_ip, ntohs(peer.sin_port));
                }
            } else if (events[i].data.u64 == 1) {
                if (!control(fd)) { rc=0; goto end; }
            } else {
                uint64_t tag = events[i].data.u64;
                IngressClient* c = find_event_client(tag);
                if (!c) continue;
                if (!camera_connection_current(c)) {
                    remove_ingress_client(epoll_fd, c);
                    continue;
                }
                if ((tag & 3) == 3) {
                    if (!receive_feedback(c)) remove_ingress_client(epoll_fd, c);
                    continue;
                }
                if (events[i].events & (EPOLLRDHUP | EPOLLHUP | EPOLLERR)) {
                    remove_ingress_client(epoll_fd, c);
                    continue;
                }
                if (!c->paused_us && (events[i].events & EPOLLIN)) process_ingress_data(epoll_fd, c);
                c = find_event_client(tag); /* recv can disconnect/free the client */
                if (c && (events[i].events & EPOLLOUT) && !flush_feedback(c)) {
                    remove_ingress_client(epoll_fd, c);
                }
            }
        }
        /* Service control and feedback first. Only bursts shorten epoll's
         * normal wait. No per-stream timers or idle pacing ticks. */
        timeout = 100;
        uint64_t now = now_ms();
        for (int i=g_client_count-1; i>=0; --i) {
            IngressClient *c = g_clients[i];
            if (c->trace && now >= c->trace->report.until_ms) end_trace(c);
            if (!camera_connection_current(c) || now-c->last_activity_monotonic_ms>CLIENT_IDLE_TIMEOUT_SEC*1000)
                remove_ingress_client(epoll_fd,c);
            else {
                check_freshness(c, now);
                if (!c->paused_us) continue;
                process_ingress_data(epoll_fd,c);
                if (i < g_client_count && g_clients[i]->paused_us) timeout = 1;
            }
        }
        if (g_pending && !flush_events(notify_fd)) goto end;
    }
end:
    while (g_client_count) remove_ingress_client(epoll_fd,g_clients[0]);
    g_routes.count = 0;
    g_pending = false;
    if (ingress_listen_fd>=0) close(ingress_listen_fd);
    if (epoll_fd>=0) close(epoll_fd);
    if (g_udp_sock>=0) close(g_udp_sock);
    return rc;
}
