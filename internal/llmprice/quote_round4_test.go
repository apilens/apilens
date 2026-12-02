package llmprice

import "testing"

// Pre-merge follow-up of P9 (items 1, 2): which recorded error types mean the
// provider answered (a failed call with no usage then costs $0) and which a
// client-side failure (the call stays unpriced).
func TestProviderAnsweredErrorTypes(t *testing.T) {
	answered := []string{
		// OpenAI, Anthropic and the SDKs' own codes.
		"rate_limit_error", "server_error", "http_502", "requests", "stream_error", "overloaded_error", "content_filter",
		// Gemini and Vertex error.status.
		"RESOURCE_EXHAUSTED", "INVALID_ARGUMENT", "UNAVAILABLE", "DEADLINE_EXCEEDED",
		// Bedrock, and its event-stream exceptions.
		"ThrottlingException", "ValidationException", "ServiceUnavailableException", "ModelStreamErrorException",
		"throttlingException", "modelStreamErrorException", "ModelTimeoutException", "InternalServerException", "AccessDeniedException",
		// Azure OpenAI.
		"DeploymentNotFound", "OperationNotSupported",
	}
	client := []string{
		"", "APITimeoutError", "APIConnectionError", "AbortError", "ReadTimeout", "ConnectException", "SocketTimeoutException",
		"Error", "TypeError", "CancelledError",
		// Lower-case client-side names: Python socket errors and the Java SDK's fallbacks.
		"timeout", "gaierror", "client_error", "ClientError", "connection_error", "connection_reset", "connection_refused",
		"TIMEOUT",
	}
	for _, e := range answered {
		if !ProviderAnswered(e) {
			t.Errorf("ProviderAnswered(%q) = false, want true (the provider answered)", e)
		}
	}
	for _, e := range client {
		if ProviderAnswered(e) {
			t.Errorf("ProviderAnswered(%q) = true, want false (a client-side failure)", e)
		}
	}
}
