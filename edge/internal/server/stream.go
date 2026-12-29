package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/ding113/claude-code-hub/edge/internal/capture"
	"github.com/ding113/claude-code-hub/edge/internal/contract"
	"github.com/ding113/claude-code-hub/edge/internal/fixer"
	"github.com/ding113/claude-code-hub/edge/internal/gate"
)

const readChunkSize = 32 << 10

type chunk struct {
	data []byte
	err  error
}

// chunkReader reads the upstream body on a goroutine so reads can race timers.
// Closing the body unblocks a pending read.
type chunkReader struct {
	ch   chan chunk
	stop chan struct{}
	// endedAtMs is the epoch ms at which the upstream read returned its terminal
	// error (EOF or failure), 0 while the body is still open. It is stamped on the
	// reader goroutine, so it excludes time spent writing earlier chunks to a slow
	// client.
	endedAtMs atomic.Int64
}

// upstreamEndedAt returns when the upstream body finished, or fallback when the
// reader has not seen the end (timeouts, aborts, client-gone drains).
func (c *chunkReader) upstreamEndedAt(fallback time.Time) time.Time {
	if ms := c.endedAtMs.Load(); ms > 0 {
		return time.UnixMilli(ms)
	}
	return fallback
}

func newChunkReader(body io.Reader) *chunkReader {
	reader := &chunkReader{ch: make(chan chunk, 1), stop: make(chan struct{})}
	go func() {
		defer close(reader.ch)
		for {
			buf := make([]byte, readChunkSize)
			n, err := body.Read(buf)
			if err != nil {
				reader.endedAtMs.Store(time.Now().UnixMilli())
			}
			var data []byte
			if n > 0 {
				data = buf[:n]
			}
			select {
			case reader.ch <- chunk{data: data, err: err}:
			case <-reader.stop:
				return
			}
			if err != nil {
				return
			}
		}
	}()
	return reader
}

func (c *chunkReader) close() { close(c.stop) }

// readerFromChunks adapts prefix chunks + a chunkReader into an io.Reader for the gate.
type gateInput struct {
	reader *chunkReader
	buf    []byte
	err    error
}

func (g *gateInput) Read(p []byte) (int, error) {
	if len(g.buf) > 0 {
		n := copy(p, g.buf)
		g.buf = g.buf[n:]
		return n, nil
	}
	if g.err != nil {
		return 0, g.err
	}
	next, ok := <-g.reader.ch
	if !ok {
		return 0, io.EOF
	}
	if next.err != nil {
		g.err = next.err
	}
	n := copy(p, next.data)
	g.buf = next.data[n:]
	if n == 0 && g.err != nil {
		return 0, g.err
	}
	return n, nil
}

type streamOutcome struct {
	endedNormally bool
	clientAborted bool
	abortReason   *string
}

func strPtr(value string) *string { return &value }

// preparedStream is an attempt that passed its pre-commit phase (gate commit or
// first non-empty chunk) and can be committed to the client.
type preparedStream struct {
	resp           *http.Response
	reader         *chunkReader
	prefix         [][]byte
	readerDone     bool
	commitMarker   *contract.GateCommit
	firstTokenAt   time.Time
	forcedStream   bool
	protocolFamily gate.Family
}

func (p *preparedStream) close() {
	p.reader.close()
	_ = p.resp.Body.Close()
}

// clientFormat returns the step's client format (claude when unset).
func clientFormat(step *contract.ExecutionStep) string {
	switch step.ClientFormat {
	case contract.FormatResponse, contract.FormatOpenAI:
		return step.ClientFormat
	}
	return contract.FormatClaude
}

// providerFormat mirrors mapProviderTypeToClientFormat (used for hedge loser metering).
func providerFormat(providerType string) string {
	switch providerType {
	case "codex":
		return contract.FormatResponse
	case "openai-compatible":
		return contract.FormatOpenAI
	}
	return contract.FormatClaude
}

func stepFamily(step *contract.ExecutionStep) gate.Family {
	if family, ok := gate.FamilyForProviderType(step.Provider.Type); ok {
		return family
	}
	return gate.FamilyAnthropic
}

// prepareStream runs the precommit gate (enforce mode, not high concurrency) or
// waits for the first non-empty chunk. On failure the body is released by the caller.
func (e *execution) prepareStream(run *attemptRun, resp *http.Response, forced bool) (*preparedStream, attemptResult) {
	step := run.step
	timers := run.timers
	ctx := run.ctx
	reader := newChunkReader(resp.Body)

	prepared := &preparedStream{resp: resp, reader: reader, forcedStream: forced, protocolFamily: stepFamily(step)}
	gateStarted := time.Now()
	precommit := step.Gate.Mode == "enforce" && !step.Gate.HighConcurrency

	if precommit {
		input := &gateInput{reader: reader}
		result := gate.Run(ctx, input, gate.Options{
			Family:              prepared.protocolFamily,
			EventCap:            step.Gate.EventCap,
			ByteCap:             step.Gate.ByteCap,
			IdleTimeout:         time.Duration(step.Gate.IdleMs) * time.Millisecond,
			CaptureCommitMarker: step.Gate.CaptureCommitMarker,
			Budget:              e.h.budget,
			OnFirstByte: func() {
				timers.markFirstByte()
				run.stopFirstByteTimer()
			},
		})
		if !result.Committed {
			reader.close()
			return nil, attemptResult{event: e.failureEvent(e.gateFailure(ctx, result), timers, run.opResults)}
		}
		prepared.prefix = result.Prefix
		prepared.readerDone = result.ReaderDone
		if result.CommitMarker != nil {
			marker := result.CommitMarker
			prepared.commitMarker = &contract.GateCommit{
				FrameIndex:        marker.FrameIndex,
				ChunkIndex:        marker.ChunkIndex,
				EventName:         marker.EventName,
				BufferedBytes:     marker.BufferedBytes,
				EchoExcludedBytes: marker.EchoExcludedBytes,
				GateWaitMs:        time.Since(gateStarted).Milliseconds(),
			}
		}
		// Bytes the gate pulled from the reader but did not consume stay in input.buf.
		if len(input.buf) > 0 {
			prepared.prefix = append(prepared.prefix, input.buf)
			input.buf = nil
		}
		if input.err != nil {
			prepared.readerDone = true
		}
	} else {
		first, ok := e.readFirstChunk(ctx, reader, step)
		if !ok.committed {
			reader.close()
			return nil, ok
		}
		timers.markFirstByte()
		run.stopFirstByteTimer()
		prepared.prefix = [][]byte{first.data}
		prepared.readerDone = first.err != nil
	}
	prepared.firstTokenAt = time.Now()
	return prepared, attemptResult{}
}

// commitStream relays a prepared attempt to the client and reports completion.
// losers (hedge mode) is called after the winner finished and returns the hedge
// loser outcomes to include in the completion report.
func (e *execution) commitStream(run *attemptRun, prepared *preparedStream, losers func() []contract.LoserResult) attemptResult {
	step := run.step
	timers := run.timers
	resp := prepared.resp
	reader := prepared.reader
	defer prepared.close()

	// COMMIT POINT: from here on nothing may fail over.
	run.markCommitted()
	run.stopFirstByteTimer()
	e.h.metrics.attempts.Add("committed_stream", 1)
	if prepared.forcedStream {
		resp.Header.Set("Content-Type", "text/event-stream; charset=utf-8")
	}
	e.writeResponseHeaders(resp)
	flusher, _ := e.w.(http.Flusher)
	if flusher != nil {
		flusher.Flush()
	}

	format := clientFormat(step)
	observer := gate.NewObserver(prepared.protocolFamily, step.Gate.ByteCap)
	compact := capture.NewCompactCaptureForFormat(format, step.Reporting.MaxCompactBytes)
	metering := capture.NewMeteringObserver(format, 0)
	var streamFixer *fixer.StreamFixer
	// Forced codex streams bypass the response fixer (ProxyResponseHandler.dispatch).
	if step.Fixer.Enabled && !prepared.forcedStream {
		streamFixer = fixer.NewStreamFixer(fixerConfig(step))
	}

	var bytesToClient int64
	clientGone := false
	meteringDone := false
	deliver := func(data []byte) {
		if len(data) == 0 {
			return
		}
		if errorSeen, drainComplete := metering.Observe(data); errorSeen || drainComplete {
			meteringDone = true
		}
		out := data
		if streamFixer != nil {
			out = streamFixer.Write(data)
		}
		if len(out) == 0 || clientGone {
			return
		}
		observer.Observe(out)
		compact.Observe(out)
		if _, err := e.w.Write(out); err != nil {
			clientGone = true
			return
		}
		bytesToClient += int64(len(out))
		e.addForwarded(int64(len(out)))
		if flusher != nil {
			flusher.Flush()
		}
	}

	for _, part := range prepared.prefix {
		deliver(part)
	}

	outcome := e.relay(step, reader, prepared.readerDone, deliver, &clientGone, &meteringDone, metering)
	// Completion is when the upstream body ended, as seen by the reader goroutine,
	// not when the last chunk reached a possibly slow client. Fall back to now (the
	// relay end, still before the fixer tail flush and the hedge loser wait) when the
	// stream stopped without an upstream end. The control plane bills time-of-day
	// windows by this instant.
	endedAt := reader.upstreamEndedAt(time.Now())

	if streamFixer != nil && !clientGone {
		if tail := streamFixer.Flush(); len(tail) > 0 {
			observer.Observe(tail)
			compact.Observe(tail)
			if _, err := e.w.Write(tail); err == nil {
				bytesToClient += int64(len(tail))
				e.addForwarded(int64(len(tail)))
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
	}

	compactText, compactTruncated, eventCount := compact.Result()
	observation := observer.Finish()
	protocol := &contract.ProtocolObservation{
		SawContent:            observation.SawContent,
		SawTerminal:           observation.SawTerminal,
		SawIncomplete:         observation.SawIncomplete,
		ObservationIncomplete: observation.ObservationIncomplete,
	}
	if observation.Failure != nil {
		protocol.Failure = &contract.ProtocolFailure{
			Verdict:      observation.Failure.Verdict,
			EventName:    observation.Failure.EventName,
			AfterContent: observation.Failure.AfterContent,
			SawMalformed: observation.Failure.SawMalformed,
		}
	}
	if outcome.clientAborted {
		// Mirrors the local client-abort path: settle from the bounded metering evidence.
		metered := metering.Finish()
		compactText = metered.Text
		protocol = &contract.ProtocolObservation{
			SawContent:            metered.SawContent,
			SawTerminal:           metered.TerminalSeen,
			SawIncomplete:         metered.IncompleteSeen,
			ObservationIncomplete: metered.SkippedOversizedFrames > 0,
			Failure:               metered.ProtocolFailure,
		}
	}

	var fixerAudit *contract.FixerAudit
	if streamFixer != nil {
		if audit := streamFixer.Audit(); audit.Hit {
			fixerAudit = &audit
		}
	}

	loserResults := []contract.LoserResult{}
	if losers != nil {
		loserResults = losers()
	}

	dispatched, firstByte := timers.snapshot()
	e.h.reporter.Complete(e.h.baseCtx, &contract.CompleteRequest{
		RequestID: e.requestID,
		EdgeToken: e.edgeToken,
		Winner: contract.WinnerResult{
			StepID:              step.StepID,
			UpstreamStatus:      resp.StatusCode,
			ResponseHeaders:     headerPairs(resp.Header),
			IsStreaming:         true,
			StreamEndedNormally: outcome.endedNormally,
			ClientAborted:       outcome.clientAborted,
			AbortReason:         outcome.abortReason,
			FirstByteSeen:       !firstByte.IsZero(),
			SSEEventCount:       eventCount,
			CompactSSE:          compactText,
			CompactTruncated:    compactTruncated,
			Protocol:            protocol,
			GateCommit:          prepared.commitMarker,
			Fixer:               fixerAudit,
			Timing: contract.WinnerTiming{
				DispatchedAtMs:  dispatched.UnixMilli(),
				FirstByteAtMs:   msPtr(firstByte),
				FirstTokenAtMs:  msPtr(prepared.firstTokenAt),
				EndedAtMs:       endedAt.UnixMilli(),
				HealthElapsedMs: time.Since(dispatched).Milliseconds(),
			},
			BytesToClient: bytesToClient,
			OpResults:     run.opResults,
		},
		Losers: loserResults,
	})
	return attemptResult{committed: true}
}

// readFirstChunk waits for the first non-empty chunk when the precommit gate is off.
func (e *execution) readFirstChunk(ctx context.Context, reader *chunkReader, step *contract.ExecutionStep) (chunk, attemptResult) {
	for {
		select {
		case <-ctx.Done():
			return chunk{}, attemptResult{event: e.failureEventFromCtx(ctx, step)}
		case next, ok := <-reader.ch:
			if !ok {
				return chunk{}, attemptResult{event: e.emptyStreamEvent()}
			}
			if len(next.data) > 0 {
				return next, attemptResult{committed: true}
			}
			if next.err != nil {
				if errors.Is(next.err, io.EOF) {
					return chunk{}, attemptResult{event: e.emptyStreamEvent()}
				}
				failure := e.classifyAttemptError(ctx, next.err, false)
				return chunk{}, attemptResult{event: &contract.NextEvent{
					Type: "failure", Failure: &failure, Dispatched: true,
					Timing: &contract.AttemptTiming{EndedAtMs: time.Now().UnixMilli()},
				}}
			}
		}
	}
}

func (e *execution) emptyStreamEvent() *contract.NextEvent {
	return &contract.NextEvent{
		Type:       "failure",
		Failure:    &contract.AttemptFailure{Kind: "empty_response", Reason: "empty_body"},
		Dispatched: true,
		Timing:     &contract.AttemptTiming{EndedAtMs: time.Now().UnixMilli()},
	}
}

func (e *execution) failureEventFromCtx(ctx context.Context, step *contract.ExecutionStep) *contract.NextEvent {
	failure := e.classifyAttemptError(ctx, context.Cause(ctx), false)
	return &contract.NextEvent{
		Type: "failure", Failure: &failure, Dispatched: true,
		Timing: &contract.AttemptTiming{EndedAtMs: time.Now().UnixMilli()},
	}
}

func (e *execution) gateFailure(ctx context.Context, result gate.Result) contract.AttemptFailure {
	if result.Failure == nil {
		err := result.ReadErr
		if err == nil {
			err = context.Cause(ctx)
		}
		if err == nil {
			err = io.ErrUnexpectedEOF
		}
		return e.classifyAttemptError(ctx, err, true)
	}
	failure := result.Failure
	switch failure.Reason {
	case "idle_timeout":
		return contract.AttemptFailure{Kind: "timeout", TimeoutType: "streaming_idle"}
	case "local_capacity":
		return contract.AttemptFailure{Kind: "local_capacity", Message: "edge prebuffer capacity exhausted"}
	}
	return contract.AttemptFailure{
		Kind:                  "gate",
		Reason:                failure.Reason,
		FrameData:             failure.FrameData,
		InferenceText:         failure.InferenceText,
		TerminalBeforeContent: failure.TerminalBeforeContent,
		FramesSeen:            failure.FramesSeen,
		BufferedBytes:         failure.BufferedBytes,
		EchoExcludedBytes:     failure.EchoExcludedBytes,
	}
}

// relay copies the rest of the upstream stream to the client after commit,
// enforcing the idle / body inactivity timeouts and draining upstream for usage
// evidence after a client disconnect.
func (e *execution) relay(
	step *contract.ExecutionStep,
	reader *chunkReader,
	readerDone bool,
	deliver func([]byte),
	clientGone *bool,
	meteringDone *bool,
	metering *capture.MeteringObserver,
) streamOutcome {
	if readerDone {
		return streamOutcome{endedNormally: true}
	}
	idle := time.Duration(step.Timeouts.IdleMs) * time.Millisecond
	bodyTimeout := time.Duration(step.Timeouts.BodyMs) * time.Millisecond
	inactivity := idle
	reason := contract.AbortStreamIdleTimeout
	if inactivity <= 0 || (bodyTimeout > 0 && bodyTimeout < inactivity) {
		inactivity = bodyTimeout
		if idle <= 0 || bodyTimeout < idle {
			reason = contract.AbortStreamResponseTimeout
		}
	}

	clientDone := e.r.Context().Done()
	var drainDeadline <-chan time.Time
	for {
		var timeout <-chan time.Time
		var timer *time.Timer
		if inactivity > 0 {
			timer = time.NewTimer(inactivity)
			timeout = timer.C
		}
		select {
		case next, ok := <-reader.ch:
			if timer != nil {
				timer.Stop()
			}
			if !ok {
				return e.endOfStream(clientGone, nil)
			}
			if len(next.data) > 0 {
				deliver(next.data)
				// After a client disconnect, stop draining once usage evidence is complete.
				if *clientGone && *meteringDone {
					return streamOutcome{clientAborted: true}
				}
			}
			if next.err != nil {
				return e.endOfStream(clientGone, next.err)
			}
		case <-timeout:
			if *clientGone {
				return streamOutcome{clientAborted: true, abortReason: strPtr(contract.AbortClientAborted)}
			}
			return streamOutcome{abortReason: strPtr(reason)}
		case <-clientDone:
			if timer != nil {
				timer.Stop()
			}
			clientDone = nil
			*clientGone = true
			metering.SwitchToDetachedMode()
			if *meteringDone {
				return streamOutcome{clientAborted: true}
			}
			drainDeadline = time.After(time.Duration(step.ClientAbortDrainMs) * time.Millisecond)
		case <-drainDeadline:
			if timer != nil {
				timer.Stop()
			}
			return streamOutcome{clientAborted: true}
		}
	}
}

func (e *execution) endOfStream(clientGone *bool, err error) streamOutcome {
	endedNormally := err == nil || errors.Is(err, io.EOF)
	if *clientGone {
		// Matches the local pump: upstream EOF during the post-disconnect drain still
		// counts as a normal end, the client abort flag carries the disconnect.
		return streamOutcome{endedNormally: endedNormally, clientAborted: true}
	}
	if endedNormally {
		return streamOutcome{endedNormally: true}
	}
	return streamOutcome{abortReason: strPtr(contract.AbortStreamUpstreamAborted)}
}
