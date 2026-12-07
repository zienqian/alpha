package handsproto_test

import (
	"encoding/json"
	"testing"

	"cloud-agent-server/pkg/handsproto"
)

func TestFrameRoundTripAndValidation(t *testing.T) {
	reqPayload := handsproto.ExecRunRequest{
		Command:   "go test ./...",
		Cwd:       ".",
		TimeoutMs: 30_000,
	}
	if err := reqPayload.Validate(); err != nil {
		t.Fatalf("expected valid exec request: %v", err)
	}

	frame, err := handsproto.NewFrame(
		handsproto.FrameRPCRequest,
		"req-123",
		"ws-alpha",
		handsproto.MethodExecRun,
		reqPayload,
	)
	if err != nil {
		t.Fatalf("NewFrame failed: %v", err)
	}
	if err := frame.Validate(); err != nil {
		t.Fatalf("expected valid frame: %v", err)
	}

	raw, err := json.Marshal(frame)
	if err != nil {
		t.Fatalf("marshal frame: %v", err)
	}

	var decoded handsproto.Frame
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal frame: %v", err)
	}
	if err := decoded.Validate(); err != nil {
		t.Fatalf("decoded frame invalid: %v", err)
	}

	var got handsproto.ExecRunRequest
	if err := decoded.DecodePayload(&got); err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	if got.Command != reqPayload.Command || got.TimeoutMs != reqPayload.TimeoutMs {
		t.Fatalf("unexpected decoded payload: %+v", got)
	}
}

func TestFrameValidationRejectsInvalid(t *testing.T) {
	cases := []struct {
		name  string
		frame handsproto.Frame
	}{
		{
			name:  "unknown type",
			frame: handsproto.Frame{Type: "bogus"},
		},
		{
			name:  "rpc request missing workspace",
			frame: handsproto.Frame{Type: handsproto.FrameRPCRequest, ReqID: "r1", Method: handsproto.MethodFSRead},
		},
		{
			name:  "rpc request unknown method",
			frame: handsproto.Frame{Type: handsproto.FrameRPCRequest, ReqID: "r1", WorkspaceID: "w1", Method: "shell.evil"},
		},
		{
			name:  "rpc stream missing seq",
			frame: handsproto.Frame{Type: handsproto.FrameRPCStream, ReqID: "r1", Seq: 0},
		},
		{
			name:  "rpc cancel missing req_id",
			frame: handsproto.Frame{Type: handsproto.FrameRPCCancel},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.frame.Validate(); err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
		})
	}
}

func TestMethodValidationBounds(t *testing.T) {
	if err := (handsproto.FSReadRequest{Path: "README.md", MaxBytes: handsproto.MaxReadBytes + 1}).Validate(); err == nil {
		t.Fatal("expected error when MaxBytes exceeds limit")
	}
	if err := (handsproto.FSListRequest{MaxEntries: handsproto.MaxListEntries + 1}).Validate(); err == nil {
		t.Fatal("expected error when MaxEntries exceeds limit")
	}
	if err := (handsproto.FSSearchRequest{Query: ""}).Validate(); err == nil {
		t.Fatal("expected error when Query is empty")
	}
	if err := (handsproto.FSEditRequest{Path: "a.go", OldText: "x", NewText: "y"}).Validate(); err == nil {
		t.Fatal("expected error when ExpectedRevision is empty")
	}
	if err := (handsproto.ExecRunRequest{Command: "echo hi", TimeoutMs: handsproto.MaxExecTimeoutMs + 1}).Validate(); err == nil {
		t.Fatal("expected error when TimeoutMs exceeds limit")
	}
}
