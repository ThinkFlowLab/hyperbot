#!/bin/bash
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
if [ -f /run/hyperbot-ca.crt ]; then
  export HYPERBOT_BROWSER_HOME="$XDG_RUNTIME_DIR/browser"
  db="$HYPERBOT_BROWSER_HOME/.pki/nssdb"
  mkdir -p "$db"
  certutil -N --empty-password -d "sql:$db"
  certutil -A -n hyperbot-root -t 'C,,' -i /run/hyperbot-ca.crt -d "sql:$db"
  cat /etc/ssl/certs/ca-certificates.crt /run/hyperbot-ca.crt > "$CURL_CA_BUNDLE"
fi
if [ -n "${HYPERBOT_DESKTOP_PROXY:-}" ]; then
  python3 -I /usr/local/bin/hyperbot_desktop_proxy.py &
fi
dbus-daemon --session --address="$DBUS_SESSION_BUS_ADDRESS" --nofork --nopidfile &
bus_pid=$!

Xvfb "$DISPLAY" -screen 0 1024x768x24 -nolisten tcp &
display_pid=$!
trap 'kill "$display_pid" "$bus_pid" 2>/dev/null || true' EXIT
for step in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if xdpyinfo >/dev/null 2>&1; then break; fi
  sleep 0.2
done
xdpyinfo >/dev/null
openbox --sm-disable &
window_manager=$!
/opt/computer-use/bin/python /usr/local/bin/hyperbot_browser.py &
browser_host=$!
/usr/local/bin/hyperbot-desktop-mcp serve &
mcp_host=$!
xterm -geometry 92x25+50+55 -fa DejaVuSansMono -fs 12 -T "Hyperbot Desktop" &
shutdown() {
  /usr/local/bin/hyperbot-desktop-control shutdown || true
  kill "$mcp_host" "$browser_host" "$window_manager" "$display_pid" 2>/dev/null || true
  exit 0
}
trap shutdown INT TERM
wait -n "$display_pid" "$mcp_host"
