#!/bin/sh
# Size-based log rotation for bind-mounted /var/log/nginx.
# Env: NGINX_LOG_MAX_BYTES (default 100MiB), NGINX_LOG_ROTATE_CHECK_SEC (default 300).

MAX_BYTES="${NGINX_LOG_MAX_BYTES:-104857600}"
INTERVAL_SEC="${NGINX_LOG_ROTATE_CHECK_SEC:-300}"

rotate_if_large() {
	logfile="$1"
	[ -f "$logfile" ] || return 0
	size=$(stat -c %s "$logfile" 2>/dev/null || echo 0)
	if ! [ "$size" -gt "$MAX_BYTES" ] 2>/dev/null; then
		return 0
	fi
	ts=$(date +%Y%m%d%H%M%S)
	rotated="${logfile}.${ts}"
	mv "$logfile" "$rotated"
	kill -USR1 "$(cat /tmp/nginx.pid 2>/dev/null)" 2>/dev/null || true
	rm -f "$rotated"
}

(
	while true; do
		sleep "$INTERVAL_SEC"
		for logfile in /var/log/nginx/nginxaccess.log /var/log/nginx/nginxerror.log; do
			rotate_if_large "$logfile"
		done
	done
) &
