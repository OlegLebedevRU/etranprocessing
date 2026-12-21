package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/pion/webrtc/v4"
)

type target struct {
	Device, Mount int
	Pin           string
}
type config struct {
	URL     string
	Seconds int
	Targets []target
}

func (c config) valid() bool {
	u, err := url.Parse(c.URL)
	if err != nil || u.Scheme != "wss" || u.Hostname() == "" || u.User != nil || u.Path != "/janus-ws" || u.RawQuery != "" || u.Fragment != "" || c.Seconds < 10 || c.Seconds > 1800 || len(c.Targets) < 1 || len(c.Targets) > 15 {
		return false
	}
	devices, mounts := map[int]bool{}, map[int]bool{}
	for _, t := range c.Targets {
		if t.Device < 1000014 || t.Device > 1000028 || t.Mount <= 0 || devices[t.Device] || mounts[t.Mount] {
			return false
		}
		devices[t.Device], mounts[t.Mount] = true, true
	}
	return true
}

type metrics struct {
	Device                                                                            int
	Stage                                                                             string
	FirstIDRms, Packets, Bytes, Frames, Keyframes, Gaps, Reordered, MaxPauseMs, AgeMs int64
}
type viewer struct {
	mu sync.Mutex
	metrics
	last        time.Time
	seq         uint16
	key, broken bool
}

func (v *viewer) stage(s string) { v.mu.Lock(); defer v.mu.Unlock(); v.Stage = s }

// Tank sends single NAL units or FU-A fragments. Count complete IDRs at the marker.
func (v *viewer) packet(seq uint16, p []byte, marker bool, now, start time.Time) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	if len(p) == 0 {
		return false
	}
	if !v.last.IsZero() {
		delta := uint16(seq - v.seq)
		if delta == 0 || delta >= 32768 {
			v.Reordered++
			return false
		}
		if delta > 1 {
			v.Gaps += int64(delta - 1)
			v.broken = true
		}
		v.MaxPauseMs = max(v.MaxPauseMs, now.Sub(v.last).Milliseconds())
	}
	v.last, v.seq = now, seq
	v.Packets++
	v.Bytes += int64(len(p))
	typ := p[0] & 31
	if typ == 5 || (typ == 28 && len(p) > 1 && p[1]&159 == 133) {
		v.key = true
	}
	if !marker {
		return false
	}
	first := false
	if !v.broken {
		v.Frames++
		if v.key {
			v.Keyframes++
			if v.Keyframes == 1 {
				v.FirstIDRms = now.Sub(start).Milliseconds()
				first = true
			}
		}
	}
	v.key, v.broken = false, false
	return first
}

type event struct {
	Janus      string
	Data       struct{ ID int }
	Jsep       *webrtc.SessionDescription
	Candidate  *webrtc.ICECandidateInit
	Plugindata struct{ Data struct{ Error string } }
}
type msg map[string]any

func watch(ctx context.Context, url string, t target, v *viewer, ready chan<- int) {
	start := time.Now()
	v.stage("dial")
	ws, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{Subprotocols: []string{"janus-protocol"}})
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(256 << 10)
	var session, handle, tx int
	send := func(kind string, m msg) error {
		tx++
		m["janus"], m["transaction"] = kind, fmt.Sprint(tx)
		if session != 0 {
			m["session_id"] = session
		}
		if handle != 0 && kind == "message" {
			m["handle_id"] = handle
		}
		return wsjson.Write(ctx, ws, m)
	}
	open := func(kind string, m msg) int {
		v.stage(kind)
		if send(kind, m) != nil {
			return 0
		}
		var e event
		if wsjson.Read(ctx, ws, &e) != nil || e.Janus != "success" {
			return 0
		}
		return e.Data.ID
	}
	session = open("create", msg{})
	if session == 0 {
		return
	}
	defer func() {
		end, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		_ = wsjson.Write(end, ws, msg{"janus": "destroy", "session_id": session, "transaction": "end"})
	}()
	handle = open("attach", msg{"plugin": "janus.plugin.streaming"})
	if handle == 0 {
		return
	}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return
	}
	defer pc.Close()
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		if track.Codec().MimeType != webrtc.MimeTypeH264 {
			return
		}
		v.stage("rtp")
		for {
			p, _, err := track.ReadRTP()
			if err != nil {
				return
			}
			if v.packet(p.SequenceNumber, p.Payload, p.Marker, time.Now(), start) {
				ready <- t.Device
			}
		}
	})
	v.stage("watch")
	body := msg{"request": "watch", "id": t.Mount}
	if t.Pin != "" {
		body["pin"] = t.Pin
	}
	if send("message", msg{"body": body}) != nil {
		return
	}
	events := make(chan event)
	go func() {
		defer close(events)
		for {
			var e event
			if wsjson.Read(ctx, ws, &e) != nil {
				return
			}
			select {
			case events <- e:
			case <-ctx.Done():
				return
			}
		}
	}()
	tick := time.NewTicker(20 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if send("keepalive", msg{}) != nil {
				return
			}
		case e, ok := <-events:
			if !ok || e.Janus == "error" || e.Janus == "hangup" || e.Janus == "timeout" || e.Plugindata.Data.Error != "" {
				return
			}
			if e.Candidate != nil && e.Candidate.Candidate != "" {
				if pc.AddICECandidate(*e.Candidate) != nil {
					return
				}
			}
			if e.Jsep == nil {
				continue
			}
			v.stage("offer")
			if pc.SetRemoteDescription(*e.Jsep) != nil {
				return
			}
			answer, err := pc.CreateAnswer(nil)
			if err != nil {
				return
			}
			gathered := webrtc.GatheringCompletePromise(pc)
			if pc.SetLocalDescription(answer) != nil {
				return
			}
			select {
			case <-gathered:
			case <-ctx.Done():
				return
			}
			v.stage("ice")
			if send("message", msg{"body": msg{"request": "start"}, "jsep": msg{"type": "answer", "sdp": pc.LocalDescription().SDP, "trickle": false}}) != nil {
				return
			}
		}
	}
}

func snapshot(vs []viewer) []metrics {
	result := make([]metrics, len(vs))
	for i := range vs {
		v := &vs[i]
		v.mu.Lock()
		result[i] = v.metrics
		if !v.last.IsZero() {
			result[i].AgeMs = time.Since(v.last).Milliseconds()
		}
		v.mu.Unlock()
	}
	return result
}
func healthy(before, after []metrics, seconds float64) bool {
	for i, m := range after {
		if m.AgeMs > 1500 || m.Keyframes <= before[i].Keyframes || float64(m.Frames-before[i].Frames) < seconds*13 {
			return false
		}
	}
	return true
}

func run(c config, in *json.Decoder) bool {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	go func() { var stop any; _ = in.Decode(&stop); cancel() }()
	ready := make(chan int, len(c.Targets))
	vs := make([]viewer, len(c.Targets))
	var group sync.WaitGroup
	for i, t := range c.Targets {
		vs[i].Device = t.Device
		group.Go(func() { watch(ctx, c.URL, t, &vs[i], ready); cancel() })
	}
	timer := time.NewTimer(25 * time.Second)
	defer timer.Stop()
	out := json.NewEncoder(os.Stdout)
	n := 0
	ok := false
	var before, previous []metrics
	var started, checked time.Time
	interval := time.NewTicker(30 * time.Second)
	defer interval.Stop()
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case <-interval.C:
			if previous == nil {
				continue
			}
			now := time.Now()
			current := snapshot(vs)
			good := healthy(previous, current, now.Sub(checked).Seconds())
			_ = out.Encode(msg{"event": "interval", "seconds": int(now.Sub(started).Round(time.Second) / time.Second), "ok": good, "viewers": current})
			if !good {
				break loop
			}
			previous, checked = current, now
		case <-timer.C:
			ok = n == len(vs)
			break loop
		case <-ready:
			n++
			if n == len(vs) {
				before = snapshot(vs)
				previous = before
				started = time.Now()
				checked = started
				interval.Reset(30 * time.Second)
				_ = out.Encode(msg{"event": "ready", "viewers": before})
				timer.Reset(time.Duration(c.Seconds) * time.Second)
			}
		}
	}
	after := snapshot(vs)
	cancel()
	group.Wait()
	ok = ok && healthy(before, after, float64(c.Seconds))
	_ = out.Encode(msg{"event": "finish", "ok": ok, "viewers": after})
	return ok
}
func main() {
	dec := json.NewDecoder(io.LimitReader(os.Stdin, 65536))
	var c config
	if dec.Decode(&c) != nil || !c.valid() {
		fmt.Fprintln(os.Stderr, "invalid receiver configuration")
		os.Exit(2)
	}
	if !run(c, dec) {
		os.Exit(1)
	}
}
