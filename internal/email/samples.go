package email

import "maps"

// Samples returns example job data for every built-in template, as the job
// carries it (times are RFC 3339 strings after the JSON round trip). The
// golden tests and cmd/emailpreview render with it; each call returns a
// fresh copy.
func Samples() map[string]map[string]any {
	out := make(map[string]map[string]any, len(samples))
	for name, data := range samples {
		out[name] = maps.Clone(data)
	}
	return out
}

var samples = map[string]map[string]any{
	"auth_code": {
		"code": "482913", "expires_in": "15 minutes", "email": "neel@acme.dev",
		"device": "Chrome on macOS", "location": "Mumbai, India", "time": "2026-12-10T14:58:00Z",
	},
	"auth_no_account": {"email": "neel@acme.dev"},
	"email_change":    {"code": "905118", "expires_in": "15 minutes", "current": "neel@acme.dev"},
	"reauth_code":     {"code": "731054", "expires_in": "10 minutes"},
	"new_signin": {
		"device": "Chrome on macOS", "method": "Passkey", "location": "Mumbai, India",
		"ip": "203.0.113.24", "time": "2026-12-10T14:58:00Z",
	},
	"invitation": {
		"org": "Acme <Labs>", "inviter": "Amit Shah", "inviter_email": "amit@acme.dev", "role": "member",
		"token": "inv_9f8e7d", "expires_at": "2026-12-17T14:58:00Z", "email": "neel@acme.dev",
		"projects": []any{map[string]any{"name": "payments-api", "role": "editor"}},
	},
	"invitation_accepted": {
		"org": "Acme <Labs>", "org_slug": "acme", "member": "Neel Bhatt", "email": "neel@acme.dev",
		"role": "member", "projects": []any{map[string]any{"name": "payments-api", "role": "editor"}},
		"time": "2026-12-10T14:58:00Z",
	},
	"org_two_factor_required": {"org": "Acme <Labs>"},
	"security_change": {
		"change": "passkey_added", "detail": "MacBook Pro", "device": "Chrome on macOS",
		"ip": "203.0.113.24", "time": "2026-12-10T14:58:00Z",
	},
	"recovery_requested": {
		"token": "rec_1a2b3c", "ip": "203.0.113.24", "time": "2026-12-10T14:58:00Z", "ready_at": "2026-12-11T14:58:00Z",
	},
	"recovery_ready": {"token": "rec_1a2b3c"},
	"alert_triggered": {
		"rule": "Checkout <errors>", "rule_id": "6f1c2a9e-0d4b-4f53-9a1e-2b7c8d9e0f11", "app": "checkout-api",
		"environment": "production", "metric": "Error rate", "value": "8.4%", "threshold": "> 5%",
		"window": "5 minutes", "started_at": "2026-12-10T14:58:00Z", "project": "payments-api",
		"event": "0b9c3a52-6a3e-4f0e-9d0b-6c2f1e7d8a41", "unsubscribe": "uns_5Jk2pQ",
	},
	"alert_resolved": {
		"rule": "Checkout <errors>", "rule_id": "6f1c2a9e-0d4b-4f53-9a1e-2b7c8d9e0f11", "app": "checkout-api",
		"environment": "production", "metric": "Error rate", "value": "1.2%", "threshold": "> 5%",
		"window": "5 minutes", "started_at": "2026-12-10T14:58:00Z", "ended_at": "2026-12-10T15:16:00Z",
		"duration": "18 minutes", "project": "payments-api", "event": "0b9c3a52-6a3e-4f0e-9d0b-6c2f1e7d8a41",
		"unsubscribe": "uns_5Jk2pQ",
	},
	"incident": {
		"reference": "INC-42", "event": "opened", "title": "Checkout requests failing",
		"severity": "critical", "state": "investigating", "environment": "production", "apps": "checkout-api, payments-api",
		"impact":    "38 consumers · 4 endpoints · 41% failing",
		"breakdown": "release v2: 83% of failures, 10% of traffic",
		"throttled": "",
		"duration":  "2 minutes", "started_at": "2026-12-10T14:58:00Z", "ended_at": "", "project": "payments-api", "ref": "42",
		"unsubscribe": "uns_8Hq1zR",
	},
	"project_change": {
		"change": "api_key_created", "project": "payments-api", "slug": "payments-api", "actor": "Amit Shah",
		"detail": "production <ingest>", "prefix": "apl_live_7Kx", "time": "2026-12-10T14:58:00Z",
	},
	"project_deletion_scheduled": {
		"project": "payments-api", "slug": "payments-api", "actor": "Amit Shah",
		"time": "2026-12-10T14:58:00Z", "purge_at": "2027-01-09T14:58:00Z",
	},
	"api_key_expiring": {
		"project": "payments-api", "slug": "payments-api", "key": "production <ingest>", "prefix": "apl_live_7Kx",
		"expires_at": "2026-12-17T00:00:00Z", "expires_in": "7 days",
	},
	"welcome":                    {"name": "Neel", "org": "Acme <Labs>", "org_slug": "acme"},
	"account_deletion_scheduled": {"email": "neel@acme.dev", "delete_after": "2027-01-09T14:58:00Z"},
}

// Variant is one email to preview: a template and the data to render it with.
type Variant struct {
	Template string
	Data     map[string]any
}

// Variants returns every email the built-in templates can send, keyed by a
// file-friendly name: each template once with its sample data, plus one
// entry per security_change and project_change value
// ("security_change-passkey_added"), the invitation with several projects,
// and the incident once resolved.
func Variants() map[string]Variant {
	out := map[string]Variant{}
	for name, data := range Samples() {
		out[name] = Variant{Template: name, Data: data}
	}
	for _, change := range securityChanges {
		data := Samples()[TemplateSecurityChange]
		data["change"] = change
		out[TemplateSecurityChange+"-"+change] = Variant{TemplateSecurityChange, data}
	}
	for _, change := range ProjectChanges {
		data := Samples()[TemplateProjectChange]
		data["change"] = change
		switch change {
		case ProjectChangeKeyCreated, ProjectChangeKeyRotated, ProjectChangeKeyRevoked:
			data["detail"] = "production <ingest>"
		case ProjectChangeDefaultAccessChanged:
			data["detail"] = "everyone in the organization can view"
		default:
			data["detail"] = ""
		}
		out[TemplateProjectChange+"-"+change] = Variant{TemplateProjectChange, data}
	}
	several := Samples()[TemplateInvitation]
	several["projects"] = []any{
		map[string]any{"name": "payments-api", "role": "editor"},
		map[string]any{"name": "checkout-web", "role": "viewer"},
		map[string]any{"name": "ledger", "role": "editor"},
	}
	out[TemplateInvitation+"-several"] = Variant{TemplateInvitation, several}
	resolved := Samples()[TemplateIncident]
	resolved["event"], resolved["state"], resolved["duration"], resolved["ended_at"] = "resolved", "resolved", "23 minutes", "2026-12-10T15:21:00Z"
	out[TemplateIncident+"-resolved"] = Variant{TemplateIncident, resolved}
	return out
}
