package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// slowClientWriter simulates a client applying backpressure: every body write
// blocks for delay before it is passed on.
type slowClientWriter struct {
	http.ResponseWriter
	delay time.Duration
}

func (w *slowClientWriter) Write(p []byte) (int, error) {
	time.Sleep(w.delay)
	return w.ResponseWriter.Write(p)
}

func (w *slowClientWriter) Flush() {
	if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

// The control plane bills time-of-day windows by winner endedAtMs, so it must be
// the moment the upstream stream ended, not the moment a slow client finished
// receiving it.
func TestStreamingEndedAtExcludesClientBackpressure(t *testing.T) {
	const writeDelay = 300 * time.Millisecond
	var upstreamDoneMs atomic.Int64
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		// One write: the reader runs at most one chunk ahead of the relay, so the test stays
		// within what the edge can observe without unbounded buffering.
		_, _ = w.Write([]byte(sseStream))
		w.(http.Flusher).Flush()
		upstreamDoneMs.Store(time.Now().UnixMilli())
	}))
	defer upstreamSrv.Close()

	control := &fakeControl{decide: executeDecision(baseStep(upstreamSrv.URL+"/v1/messages", true))}
	h := newHarnessWith(t, control, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(&slowClientWriter{ResponseWriter: w, delay: writeDelay}, r)
		})
	})
	resp := h.post(t, "/v1/messages", `{"model":"claude-sonnet","stream":true,"messages":[{"role":"user","content":"hi"}]}`, nil)
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	clientDoneMs := time.Now().UnixMilli()
	if resp.StatusCode != 200 || string(body) != sseStream {
		t.Fatalf("status=%d body=%q", resp.StatusCode, body)
	}

	report := h.reporter.waitComplete(t)
	endedAt := report.Winner.Timing.EndedAtMs
	upstreamDone := upstreamDoneMs.Load()
	if upstreamDone == 0 {
		t.Fatal("upstream completion not recorded")
	}
	// Small slack for the upstream handler return and EOF propagation.
	if endedAt > upstreamDone+150 {
		t.Fatalf("endedAtMs %d is %dms after upstream finished; client write delay leaked in",
			endedAt, endedAt-upstreamDone)
	}
	if clientDoneMs-endedAt < (writeDelay - 50*time.Millisecond).Milliseconds() {
		t.Fatalf("expected endedAtMs %d to precede client completion %d by at least one write delay",
			endedAt, clientDoneMs)
	}
	if endedAt < report.Winner.Timing.DispatchedAtMs {
		t.Fatalf("endedAtMs %d before dispatch %d", endedAt, report.Winner.Timing.DispatchedAtMs)
	}
}

// A hedge loser whose buffered prefix already held the terminal frame, while the upstream
// connection is still open, completed when the prefix arrived, not at the drain instant.
func TestLoserEndedAtUsesPrefixArrivalWhenPrefixCompletes(t *testing.T) {
	pipeReader, pipeWriter := io.Pipe()
	defer pipeWriter.Close()
	reader := newChunkReader(pipeReader)
	defer reader.close()

	prefixAt := time.Now().Add(-2 * time.Second)
	now := time.Now()
	prepared := &preparedStream{reader: reader, firstTokenAt: prefixAt}

	if got := loserEndedAt(prepared, true, now); !got.Equal(prefixAt) {
		t.Fatalf("prefix-complete loser ended at %v, want prefix arrival %v", got, prefixAt)
	}
	if got := loserEndedAt(prepared, false, now); !got.Equal(now) {
		t.Fatalf("incomplete loser ended at %v, want drain end %v", got, now)
	}

	// Once the reader has seen the upstream EOF, that instant wins.
	_ = pipeWriter.Close()
	<-reader.ch
	ended := reader.endedAtMs.Load()
	if ended == 0 {
		t.Fatal("reader did not stamp EOF")
	}
	if got := loserEndedAt(prepared, true, now); got.UnixMilli() != ended {
		t.Fatalf("ended loser at %v, want EOF %d", got, ended)
	}
}
