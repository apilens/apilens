// Command emailpreview renders every built-in email template with its sample
// data into a folder, to review the design in a browser. It sends nothing.
//
//	go run ./cmd/emailpreview -out /tmp/emails
//
// For each email it writes <name>.html (light), <name>.dark.html (the dark
// palette forced on, whatever the browser's setting) and <name>.txt (the
// subject and plain-text part), plus an index.html linking them all.
package main

import (
	"cmp"
	"flag"
	"fmt"
	"html"
	"log"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/apilens/apilens/internal/platform/email"
)

const darkQuery = "@media (prefers-color-scheme: dark)"

func main() {
	out := flag.String("out", "emails", "folder to write the previews to")
	ui := flag.String("ui", "http://localhost:3000", "public UI URL the email links point at")
	logo := flag.String("logo", "", "hosted lockup URL (email.logo_url); empty shows the text wordmark")
	logoDark := flag.String("logo-dark", "", "dark-mode lockup URL (email.logo_dark_url)")
	support := flag.String("support", "help@example.com", "support address (email.support_email); empty leaves the Get help link out")
	flag.Parse()
	if err := run(*out, *ui, *logo, *logoDark, *support); err != nil {
		log.Fatal(err)
	}
}

func run(out, ui, logo, logoDark, support string) error {
	r, err := email.DefaultRenderer(email.WithPublicUIURL(ui), email.WithLogo(logo, logoDark), email.WithSupport(support))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	variants := email.Variants()
	names := slices.SortedFunc(maps.Keys(variants), cmp.Compare[string])
	var index strings.Builder
	index.WriteString("<!doctype html><meta charset=utf-8><title>APILens emails</title>" +
		"<style>body{font:14px/1.5 system-ui,sans-serif;margin:32px}td{padding:4px 12px 4px 0}</style>" +
		"<h1>APILens emails</h1><table><tr><th align=left>Email</th><th align=left>Subject</th><th></th><th></th><th></th></tr>")
	for _, name := range names {
		v := variants[name]
		msg, err := r.Render(v.Template, "neel@acme.dev", v.Data)
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		dark := strings.Replace(msg.HTML, darkQuery, "@media all", 1)
		if dark == msg.HTML {
			return fmt.Errorf("%s: no %q block to force", name, darkQuery)
		}
		files := map[string]string{
			name + ".html":      msg.HTML,
			name + ".dark.html": dark,
			name + ".txt":       "Subject: " + msg.Subject + "\n\n" + msg.Text,
		}
		for file, body := range files {
			if err := os.WriteFile(filepath.Join(out, file), []byte(body), 0o644); err != nil {
				return err
			}
		}
		fmt.Fprintf(&index, `<tr><td>%s</td><td>%s</td><td><a href="%s.html">light</a></td><td><a href="%s.dark.html">dark</a></td><td><a href="%s.txt">text</a></td></tr>`,
			html.EscapeString(name), html.EscapeString(msg.Subject), name, name, name)
	}
	index.WriteString("</table>")
	if err := os.WriteFile(filepath.Join(out, "index.html"), []byte(index.String()), 0o644); err != nil {
		return err
	}
	fmt.Printf("wrote %d emails to %s/index.html\n", len(names), out)
	return nil
}
