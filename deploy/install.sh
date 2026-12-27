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

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() {
	printf '\033[31merror:\033[0m %s\n' "$*" >&2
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

	printf '\n\033[1mapiLens is running.\033[0m\n\n'
	printf '  Dashboard   http://localhost:%s\n' "$web_port"
	printf '  Ingest      http://localhost:%s/v1   (OpenTelemetry: /otlp)\n' "$ingest_port"
	printf '  Files       %s\n\n' "$compose_dir"
	if [ -n "$link" ]; then
		printf '  Sign in as %s (works once, for 15 minutes):\n    %s\n\n' "$email" "$link"
		[ -n "${key:-}" ] && printf '  Ingest API key for the SDK:\n    %s\n\n' "$key"
	else
		printf '  Open the dashboard and create an account. No email is sent until you\n'
		printf '  configure SMTP; read the sign-in code with:\n'
		printf '    cd %s && docker compose logs apilens | grep -i "not delivered"\n\n' "$compose_dir"
	fi
	printf '  Upgrade: run this installer again.  Stop: cd %s && docker compose down\n' "$compose_dir"
	printf '  Back up %s: it holds the keys to your data.\n' "$env_file"
}

main "$@"
