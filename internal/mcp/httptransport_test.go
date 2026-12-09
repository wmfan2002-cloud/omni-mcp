package mcp

import (
	"testing"
	"time"
)

func TestSSEKeepaliveRefreshesSessionActivity(t *testing.T) {
	transport := NewHTTPTransport(NewServer(Implementation{Name: "test", Version: "1"}, nil, nil), HTTPOptions{})
	defer transport.Close()

	lastSeen := time.Now().Add(-transport.opt.SessionTTL / 2)
	transport.mu.Lock()
	transport.sessions["sess_test"] = &session{id: "sess_test", lastSeen: lastSeen}
	transport.mu.Unlock()

	transport.touchSession("sess_test")

	transport.mu.Lock()
	got := transport.sessions["sess_test"].lastSeen
	transport.mu.Unlock()
	if !got.After(lastSeen) {
		t.Fatalf("SSE keepalive must refresh session lastSeen: before=%v after=%v", lastSeen, got)
	}
}

func TestHTTPTransportCloseStopsSessionReaper(t *testing.T) {
	transport := NewHTTPTransport(NewServer(Implementation{Name: "test", Version: "1"}, nil, nil), HTTPOptions{})
	transport.Close()

	select {
	case <-transport.done:
	case <-time.After(time.Second):
		t.Fatal("session reaper did not stop after Close")
	}
}
