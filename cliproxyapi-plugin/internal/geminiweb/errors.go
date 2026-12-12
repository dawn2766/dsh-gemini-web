package geminiweb

import (
	"context"
	"errors"
	"fmt"
	"net/http"
)

// ErrorCode classifies Gemini-Web failures for retry, car failover, and HTTP mapping.
type ErrorCode string

const (
	CodeAuth                  ErrorCode = "AUTH"
	CodeQuota                 ErrorCode = "QUOTA"
	CodeRateLimit             ErrorCode = "RATE_LIMIT"
	CodeContextWindowExceeded ErrorCode = "CONTEXT_WINDOW_EXCEEDED"
	CodeContentRefused        ErrorCode = "CONTENT_REFUSED"
	CodeTimeout               ErrorCode = "TIMEOUT"
	CodeTransport             ErrorCode = "TRANSPORT"
	CodeServer                ErrorCode = "SERVER"
	CodeEmpty                 ErrorCode = "EMPTY"
	CodeUnknown               ErrorCode = "UNKNOWN"
)

// Error is a structured Gemini-Web failure.
type Error struct {
	Code         ErrorCode
	Message      string
	UpstreamCode int
	HTTPStatus   int
	Retryable    bool
	CarScoped    bool
	FlaggedWords []string
	Cause        error
}

func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.UpstreamCode != 0 {
		return fmt.Sprintf("gemini-web [%s] (upstream %d): %s", e.Code, e.UpstreamCode, e.Message)
	}
	return fmt.Sprintf("gemini-web [%s]: %s", e.Code, e.Message)
}

func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

// AsError extracts a *Error from err if present.
func AsError(err error) (*Error, bool) {
	var gwErr *Error
	if errors.As(err, &gwErr) {
		return gwErr, true
	}
	return nil, false
}

// HTTPStatusFor maps a Gemini-Web error to an OpenAI-compatible HTTP status code.
func HTTPStatusFor(err error) int {
	if errors.Is(err, context.DeadlineExceeded) {
		return http.StatusGatewayTimeout
	}
	gwErr, ok := AsError(err)
	if !ok {
		return http.StatusBadGateway
	}
	switch gwErr.Code {
	case CodeAuth:
		return http.StatusUnauthorized
	case CodeQuota, CodeRateLimit:
		return http.StatusTooManyRequests
	case CodeContextWindowExceeded, CodeContentRefused:
		return http.StatusBadRequest
	case CodeTimeout:
		return http.StatusGatewayTimeout
	case CodeTransport, CodeServer, CodeEmpty:
		return http.StatusBadGateway
	default:
		if gwErr.HTTPStatus >= 400 && gwErr.HTTPStatus < 600 {
			return gwErr.HTTPStatus
		}
		return http.StatusBadGateway
	}
}
