package main

import (
	"testing"
	"time"
)

func TestWindow(t *testing.T) {
	v := viewer{}
	start := time.Now()
	send := func(n uint16, m bool, b ...byte) bool { return v.packet(n, b, m, start.Add(time.Second), start) }
	if send(65535, false, 28, 133) || !send(0, true, 28, 69) || send(0, true, 5) || send(2, true, 5) || send(3, true, 5) {
		t.Fatal("first IDR")
	}
	if v.Keyframes != 2 || v.Frames != 2 || v.Gaps != 1 || v.Reordered != 1 || v.FirstIDRms != 1000 {
		t.Fatal(v.metrics)
	}
}
func TestTargets(t *testing.T) {
	c := config{"wss://localhost/janus-ws", 10, []target{{1000014, 1, ""}, {1000015, 2, ""}}}
	if !c.valid() {
		t.Fatal("valid targets")
	}
	for _, bad := range []target{{1000014, 3, ""}, {1000016, 2, ""}, {773, 4, ""}} {
		if (config{c.URL, 10, append(c.Targets, bad)}).valid() {
			t.Fatal("not 1:1")
		}
	}
}

func TestStalledWindow(t *testing.T) {
	start := []metrics{{Frames: 1000, Keyframes: 30}}
	for _, bad := range []metrics{{Frames: 1400, Keyframes: 30}, {Frames: 1100, Keyframes: 31}, {Frames: 1400, Keyframes: 32, AgeMs: 2000}} {
		if healthy(start, []metrics{bad}, 30) {
			t.Fatal("stalled stream accepted")
		}
	}
	if !healthy(start, []metrics{{Frames: 1450, Keyframes: 60}}, 30) {
		t.Fatal("good window")
	}
}
