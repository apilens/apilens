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
	"auth_code":       {"code": "482913", "expires_in": "15 minutes"},
	"auth_no_account": {"email": "ada+test@example.com"},
	"email_change":    {"code": "073518", "expires_in": "15 minutes"},
	"reauth_code":     {"code": "590214", "expires_in": "15 minutes"},
	"new_signin": {
		"device": "Firefox on macOS", "ip": "203.0.113.7", "time": "2026-11-04T09:30:00Z",
	},
	"invitation": {
		"org": "Acme <Labs>", "inviter": "Ada Lovelace", "role": "member",
		"token": "inv_9f8e7d", "expires_at": "2026-11-11T09:30:00Z",
		"project": "Shop <EU>", "project_role": "editor",
	},
	"security_change": {
		"change": "passkey_added", "device": "Safari on iOS", "ip": "2001:db8::1", "time": "2026-11-04T09:30:00Z",
	},
	"recovery_requested": {
		"token": "rec_1a2b3c", "ip": "198.51.100.4", "time": "2026-11-04T09:30:00Z", "ready_at": "2026-11-05T09:30:00Z",
	},
	"recovery_ready": {"token": "rec_1a2b3c"},
	"alert_triggered": {
		"rule": "Checkout <5xx> rate", "app": "storefront", "environment": "production", "metric": "Error rate",
		"value": "12.5%", "threshold": "> 5%", "window": "5 minutes", "started_at": "2026-11-04T09:30:00Z",
		"project": "shop", "event": "0b9c3a52-6a3e-4f0e-9d0b-6c2f1e7d8a41",
	},
	"alert_resolved": {
		"rule": "Checkout <5xx> rate", "app": "storefront", "environment": "production", "metric": "Error rate",
		"value": "1.2%", "threshold": "> 5%", "window": "5 minutes", "started_at": "2026-11-04T09:30:00Z",
		"ended_at": "2026-11-04T10:05:00Z", "project": "shop", "event": "0b9c3a52-6a3e-4f0e-9d0b-6c2f1e7d8a41",
	},
	"incident": {
		"reference": "INC-42", "event": "opened", "title": "Checkout <5xx> rate on storefront · production",
		"severity": "High", "state": "Open", "environment": "production", "apps": "storefront, billing",
		"impact":    "38 consumers · 4 endpoints · 41% failing",
		"breakdown": "release v2: 83% of failures, 10% of traffic",
		"throttled": "Acme, Globex",
		"duration":  "2 minutes", "started_at": "2026-11-04T09:30:00Z", "ended_at": "", "project": "shop", "ref": "42",
	},
	"project_change": {
		"change": "api_key_created", "project": "Shop <EU>", "slug": "shop-eu", "actor": "Ada Lovelace",
		"detail": "checkout <prod>", "time": "2026-11-04T09:30:00Z",
	},
	"project_deletion_scheduled": {
		"project": "Shop <EU>", "slug": "shop-eu", "actor": "Ada Lovelace",
		"time": "2026-11-04T09:30:00Z", "purge_at": "2026-11-11T09:30:00Z",
	},
	"api_key_expiring": {
		"project": "Shop <EU>", "slug": "shop-eu", "key": "checkout <prod>", "prefix": "apl_live_a1b2",
		"expires_at": "2026-11-11T09:30:00Z",
	},
}

// Variant is one email to preview: a template and the data to render it with.
type Variant struct {
	Template string
	Data     map[string]any
}

// Variants returns every email the built-in templates can send, keyed by a
// file-friendly name: each template once with its sample data, plus one
// entry per security_change and project_change value
// ("security_change-passkey_added").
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
			data["detail"] = "checkout <prod>"
		case ProjectChangeDefaultAccessChanged:
			data["detail"] = "everyone in the organization can view"
		default:
			data["detail"] = ""
		}
		out[TemplateProjectChange+"-"+change] = Variant{TemplateProjectChange, data}
	}
	return out
}
