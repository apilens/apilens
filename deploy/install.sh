#!/bin/sh
# apiLens one-step installer: self-hosts apiLens with Docker Compose.
#
#   curl -fsSL https://raw.githubusercontent.com/apilens/apilens/main-sandbox/deploy/install.sh | sh
#
# or, from a checkout of the repository:
#
#   ./deploy/install.sh
#
# It downloads the source (unless run from a checkout), writes
# deploy/compose/.env with fresh random secrets, starts the stack and waits
# until it is healthy. Run it again to upgrade: existing secrets are kept.
#
# Options (each also has an environment variable):
#   --dir DIR        where to install (APILENS_DIR, default ./apilens)
#   --ref REF        git branch or tag to install (APILENS_REF, default main-sandbox)
#   --email EMAIL    create EMAIL as the first owner and print a sign-in link
#                    (APILENS_EMAIL); no email is sent
#   --org SLUG       organization the first owner gets (APILENS_ORG, default "default")
#   --build          build the images from source instead of pulling them (APILENS_BUILD=1)
#   -h, --help       show this help
#
# Ports: APILENS_WEB_PORT (dashboard, default 3000) and APILENS_INGEST_PORT
# (API and ingest, default 8080) are written to .env on the first install.

# Everything runs inside main, so a download cut short runs nothing.
set -eu

REPO="apilens/apilens"

# Colours only on a terminal, and never with NO_COLOR.
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
	B=$(printf '\033[1m') D=$(printf '\033[2m') G=$(printf '\033[32m') C=$(printf '\033[36m')
	Y=$(printf '\033[33m') E=$(printf '\033[31m') R=$(printf '\033[0m')
else
	B='' D='' G='' C='' Y='' E='' R=''
fi

say() { printf '%s==>%s %s\n' "$B" "$R" "$*"; }
warn() { printf '%swarning:%s %s\n' "$Y" "$R" "$*" >&2; }
die() {
	printf '%serror:%s %s\n' "$E" "$R" "$*" >&2
	exit 1
}

usage() {
	cat <<'USAGE'
apiLens installer: self-host apiLens with Docker Compose.

Usage: install.sh [--dir DIR] [--ref REF] [--email EMAIL] [--org SLUG] [--build]

  --dir DIR      where to install (APILENS_DIR, default ./apilens)
  --ref REF      git branch or tag to install (APILENS_REF, default main-sandbox)
  --email EMAIL  create EMAIL as the first owner and print a sign-in link (APILENS_EMAIL)
  --org SLUG     the first owner's organization (APILENS_ORG, default "default")
  --build        build the images from source instead of pulling them (APILENS_BUILD=1)

Ports: APILENS_WEB_PORT (default 3000), APILENS_INGEST_PORT (default 8080).
USAGE
}

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required: $2"; }

# secret prints N random bytes, hex (or base64 with "b64").
secret() {
	if command -v openssl >/dev/null 2>&1; then
		if [ "${2:-}" = b64 ]; then openssl rand -base64 "$1"; else openssl rand -hex "$1"; fi
	elif [ "${2:-}" = b64 ]; then
		head -c "$1" /dev/urandom | base64 | tr -d '\n'
	else
		head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
	fi
}

# setenv KEY VALUE FILE replaces KEY's line in FILE (no sed -i: it differs on macOS).
setenv() {
	awk -v k="$1" -v v="$2" 'BEGIN { done = 0 }
		index($0, k "=") == 1 { print k "=" v; done = 1; next }
		{ print }
		END { if (!done) print k "=" v }' "$3" >"$3.tmp" && mv "$3.tmp" "$3"
}

main() {
	dir="${APILENS_DIR:-./apilens}"
	ref="${APILENS_REF:-main-sandbox}"
	email="${APILENS_EMAIL:-}"
	org="${APILENS_ORG:-default}"
	build="${APILENS_BUILD:-0}"
	web_port="${APILENS_WEB_PORT:-3000}"
	ingest_port="${APILENS_INGEST_PORT:-8080}"

	while [ $# -gt 0 ]; do
		case "$1" in
		--dir) dir="${2:?--dir needs a value}"; shift 2 ;;
		--ref) ref="${2:?--ref needs a value}"; shift 2 ;;
		--email) email="${2:?--email needs a value}"; shift 2 ;;
		--org) org="${2:?--org needs a value}"; shift 2 ;;
		--build) build=1; shift ;;
		-h | --help) usage; exit 0 ;;
		*) die "unknown option: $1 (see --help)" ;;
		esac
	done

	need docker "install Docker from https://docs.docker.com/get-docker/"
	docker info >/dev/null 2>&1 || die "cannot reach the Docker daemon: is it running, and may this user use it?"
	docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (the 'docker compose' plugin)"

	# On a terminal, offer to create the first owner now, before the long part.
	if [ -z "$email" ] && [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
		printf '%sEmail for the first owner%s (Enter to skip and sign up in the browser): ' "$B" "$R"
		read -r email </dev/tty || email=""
	fi
	case "$email" in
	"" | *@*.*) ;;
	*) die "not an email address: $email" ;;
	esac

	# Run from a checkout: use it. Otherwise download the source.
	here=$(cd "$(dirname "$0")" 2>/dev/null && pwd || true)
	if [ -n "$here" ] && [ -f "$here/compose/compose.yaml" ] && [ -f "$here/docker/Dockerfile" ]; then
		root=$(cd "$here/.." && pwd)
		say "Using the checkout at $root"
	else
		need curl "install curl"
		need tar "install tar"
		root="$dir"
		if [ -f "$root/deploy/compose/compose.yaml" ]; then
			say "Updating $root to $ref"
		else
			say "Downloading apiLens ($ref, about 45 MB) into $root"
		fi
		mkdir -p "$root"
		root=$(cd "$root" && pwd)
		# To a file first, so a stalled or cut connection is retried instead of
		# leaving a half-unpacked tree; a transfer under 1 KB/s for 30s counts as stalled.
		tgz=$(mktemp "${TMPDIR:-/tmp}/apilens.XXXXXX")
		trap 'rm -f "$tgz"' EXIT
		curl -fSL --retry 5 --retry-delay 2 --speed-limit 1024 --speed-time 30 \
			--progress-bar -o "$tgz" "https://codeload.github.com/$REPO/tar.gz/$ref" ||
			die "could not download $REPO at $ref"
		tar -xzf "$tgz" -C "$root" --strip-components=1 || die "could not unpack the download"
		rm -f "$tgz"
	fi

	compose_dir="$root/deploy/compose"
	env_file="$compose_dir/.env"
	cd "$compose_dir"

	if [ -f "$env_file" ]; then
		say "Keeping the secrets in $env_file"
	else
		say "Writing $env_file with new secrets"
		cp .env.example "$env_file"
		for k in POSTGRES_PASSWORD CLICKHOUSE_PASSWORD VALKEY_PASSWORD SESSION_SECRET SPICEDB_PRESHARED_KEY; do
			setenv "$k" "$(secret 32)" "$env_file"
		done
		setenv APILENS_IDENTITY__KEY_ENCRYPTION_KEY "$(secret 32 b64)" "$env_file"
		setenv APILENS_WEB_PORT "$web_port" "$env_file"
		setenv APILENS_INGEST_PORT "$ingest_port" "$env_file"
		setenv APILENS_PUBLIC_URL "http://localhost:$web_port" "$env_file"
		setenv APILENS_PUBLIC_INGEST_URL "http://localhost:$ingest_port" "$env_file"
		setenv APILENS_IDENTITY__ISSUER "http://localhost:$ingest_port" "$env_file"
	fi
	chmod 600 "$env_file"
	# Read the ports back: a re-run keeps what the first install wrote.
	web_port=$(sed -n 's/^APILENS_WEB_PORT=//p' "$env_file" | tail -n 1)
	ingest_port=$(sed -n 's/^APILENS_INGEST_PORT=//p' "$env_file" | tail -n 1)

	# Prefer the published images; build from source when they cannot be pulled.
	if [ "$build" != 1 ]; then
		say "Pulling images"
		# Name the services: a bare pull (or --ignore-buildable) skips images
		# that can be built, so it succeeds without them.
		if ! docker compose pull --quiet apilens web >/dev/null 2>&1; then
			warn "could not pull the apiLens images; building them from source (takes a few minutes)"
			build=1
		fi
	fi
	if [ "$build" = 1 ]; then
		say "Building and starting apiLens"
		docker compose up -d --wait --build ||
			die "apiLens did not start. See why: cd $compose_dir && docker compose logs"
	else
		say "Starting apiLens"
		docker compose up -d --wait --no-build ||
			die "apiLens did not start. See why: cd $compose_dir && docker compose logs"
	fi

	link=""
	if [ -n "$email" ]; then
		say "Creating $email as owner of \"$org\""
		out=$(docker compose run --rm -T --entrypoint /apilens apilens seed \
			-org-slug="$org" -project-slug="$org" -user-email="$email") ||
			die "could not create the first owner"
		link=$(printf '%s\n' "$out" | tail -n 1 | sed -n 's/.*"magic_link":"\([^"]*\)".*/\1/p' | sed 's/\\u0026/\&/g')
		key=$(printf '%s\n' "$out" | tail -n 1 | sed -n 's/.*"api_key":"\([^"]*\)".*/\1/p')
	fi

	# The summary: where to go, how to sign in, where the secrets are.
	short() { case "$1" in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }
	cdir=$(short "$compose_dir")
	cenv=$(short "$env_file")
	section() { printf '\n  %s%s%s\n' "$B" "$1" "$R"; }
	row() { printf '    %s%-10s%s %s\n' "$D" "$1" "$R" "$2"; }

	printf '\n  %s✔ apiLens is ready%s\n' "$G$B" "$R"
	printf '  %sFolder  %s%s   %s(run the commands below in it)%s\n' "$D" "$R" "$cdir" "$D" "$R"

	section "Open the dashboard"
	printf '    %shttp://localhost:%s%s\n' "$C" "$web_port" "$R"

	section "Sign in"
	if [ -n "$link" ]; then
		row "Email" "$email"
		row "Link" "$C$link$R"
		row "" "${D}opens once, within 15 minutes$R"
	else
		row "Account" "Create one in the dashboard with your email."
		row "Code" "No email is sent until SMTP is set up; read the 6-digit code with:"
		row "" "${C}docker compose logs apilens | grep -i \"not delivered\"$R"
	fi
	row "Password" "none: apiLens signs in with an email code, a link or a passkey"
	[ -n "$link" ] && row "New link" "${C}docker compose run --rm --entrypoint /apilens apilens user magic-link -email=$email$R"

	section "Send data"
	if [ -n "${key:-}" ]; then
		row "API key" "$key"
	else
		row "API key" "create one in the dashboard: Access → API keys"
	fi
	row "Ingest" "http://localhost:$ingest_port/v1   ${D}OpenTelemetry: /otlp$R"

	section "Passwords and secrets"
	row "File" "$cenv   ${D}only you can read it$R"
	row "Holds" "POSTGRES_PASSWORD, CLICKHOUSE_PASSWORD, VALKEY_PASSWORD,"
	row "" "SESSION_SECRET, SPICEDB_PRESHARED_KEY, APILENS_IDENTITY__KEY_ENCRYPTION_KEY"
	row "Show" "${C}grep -E 'PASSWORD|SECRET|_KEY=' .env$R"
	row "" "${Y}Back it up with your data: losing it signs everyone out.$R"

	section "Manage"
	row "Status" "docker compose ps"
	row "Logs" "docker compose logs -f apilens"
	row "Stop" "docker compose down        ${D}data is kept; down -v deletes it$R"
	row "Upgrade" "run the installer again    ${D}secrets and data are kept$R"
	row "Docs" "https://docs.apilens.ai/self-host/install"
	printf '\n'
}

main "$@"
