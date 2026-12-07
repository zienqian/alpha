package metrics

import (
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"

	"github.com/gin-gonic/gin"
)

// Registry holds lock-free operational metrics exposed in Prometheus text format at /metrics.
type Registry struct {
	nodesOnline atomic.Int64
	runsActive  atomic.Int64

	runsCompleted atomic.Int64
	runsCancelled atomic.Int64
	runsFailed    atomic.Int64

	inputTokens  atomic.Int64
	outputTokens atomic.Int64

	handsRPCOK  atomic.Int64
	handsRPCErr atomic.Int64

	http2xx atomic.Int64
	http4xx atomic.Int64
	http5xx atomic.Int64
}

func New() *Registry {
	return &Registry{}
}

func (r *Registry) SetNodesOnline(n int) {
	if r == nil {
		return
	}
	r.nodesOnline.Store(int64(n))
}

func (r *Registry) IncRunsActive(delta int64) {
	if r == nil {
		return
	}
	r.runsActive.Add(delta)
}

func (r *Registry) RecordRunFinished(status string, inTokens, outTokens int) {
	if r == nil {
		return
	}
	switch status {
	case "completed":
		r.runsCompleted.Add(1)
	case "cancelled":
		r.runsCancelled.Add(1)
	default:
		r.runsFailed.Add(1)
	}
	if inTokens > 0 {
		r.inputTokens.Add(int64(inTokens))
	}
	if outTokens > 0 {
		r.outputTokens.Add(int64(outTokens))
	}
}

func (r *Registry) RecordHandsRPC(ok bool) {
	if r == nil {
		return
	}
	if ok {
		r.handsRPCOK.Add(1)
	} else {
		r.handsRPCErr.Add(1)
	}
}

func (r *Registry) RecordHTTPStatus(code int) {
	if r == nil {
		return
	}
	switch {
	case code >= 500:
		r.http5xx.Add(1)
	case code >= 400:
		r.http4xx.Add(1)
	default:
		r.http2xx.Add(1)
	}
}

// Middleware records HTTP status class metrics for every request.
func (r *Registry) Middleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Next()
		r.RecordHTTPStatus(c.Writer.Status())
	}
}

// Handler renders Prometheus 0.0.4 text exposition format.
func (r *Registry) Handler(c *gin.Context) {
	var b strings.Builder
	b.WriteString("# HELP alpha_cloud_nodes_online Number of handsd nodes currently connected via WSS.\n")
	b.WriteString("# TYPE alpha_cloud_nodes_online gauge\n")
	fmt.Fprintf(&b, "alpha_cloud_nodes_online %d\n", r.nodesOnline.Load())

	b.WriteString("# HELP alpha_cloud_runs_active Number of currently active agent runs.\n")
	b.WriteString("# TYPE alpha_cloud_runs_active gauge\n")
	fmt.Fprintf(&b, "alpha_cloud_runs_active %d\n", r.runsActive.Load())

	b.WriteString("# HELP alpha_cloud_runs_total Total completed agent runs by terminal status.\n")
	b.WriteString("# TYPE alpha_cloud_runs_total counter\n")
	fmt.Fprintf(&b, "alpha_cloud_runs_total{status=\"completed\"} %d\n", r.runsCompleted.Load())
	fmt.Fprintf(&b, "alpha_cloud_runs_total{status=\"cancelled\"} %d\n", r.runsCancelled.Load())
	fmt.Fprintf(&b, "alpha_cloud_runs_total{status=\"failed\"} %d\n", r.runsFailed.Load())

	b.WriteString("# HELP alpha_cloud_tokens_total Total LLM tokens processed by direction.\n")
	b.WriteString("# TYPE alpha_cloud_tokens_total counter\n")
	fmt.Fprintf(&b, "alpha_cloud_tokens_total{direction=\"input\"} %d\n", r.inputTokens.Load())
	fmt.Fprintf(&b, "alpha_cloud_tokens_total{direction=\"output\"} %d\n", r.outputTokens.Load())

	b.WriteString("# HELP alpha_cloud_hands_rpc_total Total remote Hands RPC dispatches.\n")
	b.WriteString("# TYPE alpha_cloud_hands_rpc_total counter\n")
	fmt.Fprintf(&b, "alpha_cloud_hands_rpc_total{ok=\"true\"} %d\n", r.handsRPCOK.Load())
	fmt.Fprintf(&b, "alpha_cloud_hands_rpc_total{ok=\"false\"} %d\n", r.handsRPCErr.Load())

	b.WriteString("# HELP alpha_cloud_http_requests_total Total HTTP requests by status class.\n")
	b.WriteString("# TYPE alpha_cloud_http_requests_total counter\n")
	fmt.Fprintf(&b, "alpha_cloud_http_requests_total{class=\"2xx\"} %d\n", r.http2xx.Load())
	fmt.Fprintf(&b, "alpha_cloud_http_requests_total{class=\"4xx\"} %d\n", r.http4xx.Load())
	fmt.Fprintf(&b, "alpha_cloud_http_requests_total{class=\"5xx\"} %d\n", r.http5xx.Load())

	c.Data(http.StatusOK, "text/plain; version=0.0.4; charset=utf-8", []byte(b.String()))
}
