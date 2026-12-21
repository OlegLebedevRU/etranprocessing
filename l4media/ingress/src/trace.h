/* Only the epoll owner writes or reads a trace. No packet data or identifiers. */
#ifndef L4_TRACE_H
#define L4_TRACE_H

#define TRACE_FRAMES 1024
#define TRACE_LIMIT 8

typedef struct {
    uint64_t read_us, sent_us;
    uint32_t timestamp, bytes, packets, breaks, span_us, work_us, kernel_us, send_errors;
} TraceFrame;

typedef struct {
    uint64_t until_ms, frames, reads, tcp_bytes, partial, invalid, stamps, feedback_base;
    TraceFrame ring[TRACE_FRAMES];
} TraceReport;

typedef struct {
    TraceReport report;
    TraceFrame frame;
    uint64_t first_us, read_us;
    uint32_t ssrc, kernel_us;
    uint16_t next;
    bool seen;
} Trace;

_Static_assert(sizeof(TraceFrame) == 48 && sizeof(TraceReport) + 4 < 65536, "trace ABI");

static uint64_t trace_us(clockid_t clock_id) {
    struct timespec ts;
    if (clock_gettime(clock_id, &ts)) return 0;
    return (uint64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000;
}

static uint32_t elapsed_us(uint64_t end, uint64_t start) {
    if (end < start || !start) return 0;
    return end - start > UINT32_MAX ? UINT32_MAX : (uint32_t)(end - start);
}

static ssize_t trace_recv(Trace *t, int fd, void *data, size_t size) {
    struct iovec vec = {data, size};
    union { struct cmsghdr align; char buf[CMSG_SPACE(sizeof(struct timespec))]; } control;
    struct msghdr msg = {.msg_iov=&vec, .msg_iovlen=1,
                          .msg_control=control.buf, .msg_controllen=sizeof control.buf};
    ssize_t n = recvmsg(fd, &msg, 0);
    if (n <= 0) return n;
    t->read_us = trace_us(CLOCK_MONOTONIC);
    t->report.reads++;
    t->report.tcp_bytes += n;
    t->kernel_us = 0;
    /* TCP may coalesce segments. This is the last kernel stamp for the read,
     * not the age of the oldest queued byte. Never use wall time for expiry. */
    for (struct cmsghdr *p=CMSG_FIRSTHDR(&msg); p; p=CMSG_NXTHDR(&msg,p)) {
        if (p->cmsg_level != SOL_SOCKET || p->cmsg_type != SCM_TIMESTAMPNS ||
            p->cmsg_len < CMSG_LEN(sizeof(struct timespec))) continue;
        struct timespec ts;
        memcpy(&ts, CMSG_DATA(p), sizeof ts);
        t->kernel_us = elapsed_us(trace_us(CLOCK_REALTIME),
                                   (uint64_t)ts.tv_sec * 1000000 + ts.tv_nsec / 1000);
        t->report.stamps++;
    }
    return n;
}

static void trace_rtp(Trace *t, const uint8_t *p, size_t len, bool failed) {
    if (len < 12 || p[0] >> 6 != 2) {
        t->report.invalid++;
        return;
    }
    uint64_t sent = trace_us(CLOCK_MONOTONIC);
    uint16_t seq = (uint16_t)p[2] << 8 | p[3];
    uint32_t stamp, ssrc;
    memcpy(&stamp,p+4,4);
    memcpy(&ssrc,p+8,4);
    TraceFrame *f = &t->frame;
    if (!f->packets) t->first_us = t->read_us;
    if (t->seen && (t->ssrc != ssrc || t->next != seq)) f->breaks++;
    t->seen = true;
    t->next = (uint16_t)(seq + 1);
    t->ssrc = ssrc;
    f->packets++;
    f->bytes += len;
    f->send_errors += failed;
    uint32_t work = elapsed_us(sent, t->read_us);
    if (work > f->work_us) f->work_us = work;
    if (t->kernel_us > f->kernel_us) f->kernel_us = t->kernel_us;
    if (!(p[1] & 128)) return;
    f->timestamp = ntohl(stamp);
    f->read_us = t->read_us;
    f->sent_us = sent;
    f->span_us = elapsed_us(t->read_us, t->first_us);
    t->report.ring[t->report.frames++ % TRACE_FRAMES] = *f;
    *f = (TraceFrame){0};
}
#endif
