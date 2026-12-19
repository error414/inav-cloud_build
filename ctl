#!/usr/bin/env bash
# INAV Cloud Build – the single entry-point script. Configuration lives in .env.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

# Git Bash on Windows would otherwise rewrite paths like /app to C:/Program Files/Git/app.
export MSYS_NO_PATHCONV=1

usage() {
	cat <<'EOF'
Usage: ./ctl <command> [arguments]

  init              creates .env from .env.example and generates passwords;
                    adds missing keys to an existing .env
  up                builds and starts the services in the background
  dev               starts the services and syncs sources into the containers (Ctrl+C stops)
  down              stops the services (data is kept)
  restart [service] restarts the services
  build [service]   builds the images
  ps                service status
  logs [service]    shows the logs (follows)
  migrate           runs the database migrations
  psql              Postgres console
  sh <service>      shell in a container
  urls              prints the service URLs
  worker [-e file]  starts a build worker on this machine (Ctrl+C stops); with -e
                    (e.g. -e .env.worker) it reads that file and not .env
  worker [-e file] free-images
                    deletes the build images on this machine that no active release needs
  worker-add <name>  creates a worker and prints its token (for another machine)

Optional services (Adminer, test S3) are enabled in .env via COMPOSE_PROFILES.
EOF
}

random_secret() {
	head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
}

need_env() {
	if [[ ! -f .env ]]; then
		echo ".env is missing. Run first: ./ctl init" >&2
		exit 1
	fi
}

# Reads a value from .env (without executing the file as a script).
env_get() {
	local line
	line="$(grep -E "^$1=" .env | tail -n 1 || true)"
	echo "${line#*=}"
}

# Sets a value in .env (overwrites the existing line, otherwise appends a new one).
env_set() {
	if grep -qE "^$1=" .env; then
		sed -i "s|^$1=.*|$1=$2|" .env
	else
		printf '%s=%s\n' "$1" "$2" >> .env
	fi
}

# Creates a worker through the admin API and prints its token.
create_worker_token() {
	local base response token
	base="http://localhost:$(env_get HTTP_PORT)"
	response="$(curl -sS --user "$(env_get ADMIN_USER):$(env_get ADMIN_PASSWORD)" \
		-H 'content-type: application/json' -d "{\"name\":\"$1\"}" "$base/api/admin/workers")" || {
		echo "The API at $base is not responding. Are the services running (./ctl up)?" >&2
		return 1
	}
	token="$(printf '%s' "$response" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
	if [[ -z "$token" ]]; then
		echo "Failed to create the worker: $response" >&2
		return 1
	fi
	printf '%s\n' "$token"
}

cmd_init() {
	local line key created=0 added=()
	if [[ ! -f .env ]]; then
		created=1
		: > .env
		chmod 600 .env 2>/dev/null || true
	fi
	# A new .env is created in full; an existing one only gets the keys it is missing.
	while IFS= read -r line || [[ -n "$line" ]]; do
		key=""
		if [[ "$line" =~ ^([A-Z0-9_]+)= ]]; then
			key="${BASH_REMATCH[1]}"
		fi
		if [[ $created -eq 0 ]]; then
			[[ -z "$key" ]] && continue
			grep -qE "^$key=" .env && continue
			added+=("$key")
		fi
		if [[ "$line" == *=__GENERATE__ ]]; then
			line="$key=$(random_secret)"
		fi
		printf '%s\n' "$line" >> .env
	done < .env.example

	if [[ $created -eq 1 ]]; then
		echo "Created .env with generated passwords. Review it and run: ./ctl up"
	elif [[ ${#added[@]} -gt 0 ]]; then
		echo "Added to .env: ${added[*]}"
	else
		echo ".env is complete, nothing to change."
	fi
}

cmd_urls() {
	local port profiles base
	port="$(env_get HTTP_PORT)"
	profiles="$(env_get COMPOSE_PROFILES)"
	base="http://localhost:${port:-8080}"
	echo "Client:         $base/"
	echo "Admin:          $base/admin/"
	echo "API (Swagger):  $base/api/docs"
	if [[ ",$profiles," == *,adminer,* ]]; then
		echo "Adminer:        $base/adminer/?pgsql=postgres"
	fi
	if [[ ",$profiles," == *,dev,* ]]; then
		echo "Test S3:        http://localhost:$(env_get S3_HOST_PORT)"
	fi
}

command="${1:-help}"
shift || true

case "$command" in
	init)
		cmd_init
		;;
	up)
		need_env
		docker compose up -d --build --remove-orphans "$@"
		cmd_urls
		;;
	dev)
		need_env
		cmd_urls
		docker compose up --build --remove-orphans --watch "$@"
		;;
	down)
		need_env
		docker compose --profile '*' down --remove-orphans "$@"
		;;
	restart)
		need_env
		docker compose restart "$@"
		;;
	build)
		need_env
		docker compose build "$@"
		;;
	ps)
		need_env
		docker compose ps "$@"
		;;
	logs)
		need_env
		docker compose logs -f --tail=200 "$@"
		;;
	migrate)
		need_env
		if [[ "$(env_get APP_ENV)" == "dev" ]]; then
			docker compose run --rm api npm run migrate:dev
		else
			docker compose run --rm api npm run migrate
		fi
		;;
	psql)
		need_env
		docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"'
		;;
	sh)
		need_env
		if [[ $# -lt 1 ]]; then
			echo "Usage: ./ctl sh <service>" >&2
			exit 1
		fi
		docker compose exec "$1" sh
		;;
	urls)
		need_env
		cmd_urls
		;;
	worker)
		# ./ctl worker [-e env-file] [free-images]
		# With -e the worker reads only that file and .env is left alone: a worker on this machine
		# for an API elsewhere. Its token comes from ./ctl worker-add there.
		env_file=""
		action="run"
		while [[ $# -gt 0 ]]; do
			case "$1" in
				-e | --env-file)
					if [[ $# -lt 2 ]]; then
						echo "$1 needs a file, e.g. ./ctl worker -e .env.worker" >&2
						exit 1
					fi
					env_file="$2"
					shift 2
					;;
				free-images)
					action="free-images"
					shift
					;;
				*)
					# The older form without -e: ./ctl worker .env.worker
					if [[ -z "$env_file" && -f "$1" ]]; then
						env_file="$1"
						shift
					else
						echo "Unknown argument: $1" >&2
						echo "Usage: ./ctl worker [-e env-file] [free-images]" >&2
						exit 1
					fi
					;;
			esac
		done
		if [[ -n "$env_file" ]]; then
			if [[ ! -f "$env_file" ]]; then
				echo "$env_file does not exist." >&2
				exit 1
			fi
			if ! grep -qE '^WORKER_TOKEN=.+' "$env_file"; then
				echo "WORKER_TOKEN is missing in $env_file. Create it on the machine with the API: ./ctl worker-add <name>" >&2
				exit 1
			fi
			export WORKER_ENV_FILE="$env_file"
		else
			need_env
			if [[ -z "$(env_get WORKER_TOKEN)" ]]; then
				if [[ "$action" != "run" ]]; then
					echo "WORKER_TOKEN is missing in .env." >&2
					exit 1
				fi
				name="$(hostname | tr -c 'A-Za-z0-9._\n-' '-')"
				echo "WORKER_TOKEN is missing in .env, creating worker \"$name\"…"
				token="$(create_worker_token "$name")"
				env_set WORKER_TOKEN "$token"
			fi
		fi
		[[ -d node_modules ]] || npm ci
		npm run build --workspace @inav-cloud-build/worker
		if [[ "$action" == "free-images" ]]; then
			# Asks the API for the active releases and deletes the build images of everything else.
			# The worker itself may keep running.
			exec node apps/worker/dist/free-images.js
		fi
		exec node apps/worker/dist/index.js
		;;
	worker-add)
		need_env
		if [[ $# -lt 1 ]]; then
			echo "Usage: ./ctl worker-add <name>" >&2
			exit 1
		fi
		token="$(create_worker_token "$1")"
		echo "Worker \"$1\" created. Put this into .env on its machine:"
		echo
		echo "WORKER_API_URL=<URL of this API>"
		echo "WORKER_TOKEN=$token"
		echo
		echo "The token will not be shown again."
		;;
	help | -h | --help)
		usage
		;;
	*)
		echo "Unknown command: $command" >&2
		echo >&2
		usage >&2
		exit 1
		;;
esac
