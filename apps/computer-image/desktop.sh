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
if [ -f /usr/local/share/hyperbot/openbox-rc.xml ]; then
  openbox --sm-disable --config-file /usr/local/share/hyperbot/openbox-rc.xml &
else
  openbox --sm-disable &
fi
window_manager=$!
/opt/computer-use/bin/python /usr/local/bin/hyperbot_browser.py &
browser_host=$!
/usr/local/bin/hyperbot-desktop-mcp serve &
mcp_host=$!
# Paint the generated wallpaper behind the windows. It runs in the background because drawing takes a
# few seconds, and it stays alive because the X root background is reset when the client that set it
# disconnects. If python3 or the script is missing, the plain background remains and startup continues.
wallpaper_pid=
if [ -f /usr/local/bin/hyperbot-wallpaper ]; then
  python3 -I /usr/local/bin/hyperbot-wallpaper </dev/null >/dev/null 2>&1 &
  wallpaper_pid=$!
fi
xterm -geometry 92x25+50+55 -fa 'DejaVu Sans Mono' -fs 11 -T "Hyperbot Desktop" \
  -bg '#fbfcfe' -fg '#1f2430' -cr '#3b6fd8' -b 14 \
  -xrm 'XTerm*selectToClipboard: true' &
xterm_pid=$!
# If the default terminal window stays unmapped and was never managed by openbox, map it so openbox
# frames it. A window the user minimized has WM_STATE and is listed in _NET_CLIENT_LIST, so it is left alone.
recover_terminal() {
  command -v xdotool >/dev/null 2>&1 && command -v xprop >/dev/null 2>&1 && command -v xwininfo >/dev/null 2>&1 || return 0
  local attempt wid hex state clients map
  local delay=1
  for attempt in $(seq 1 40); do
    sleep "$delay"
    [ "$attempt" -ge 15 ] && delay=5
    kill -0 "$xterm_pid" 2>/dev/null || return 0
    for wid in $(xdotool search --pid "$xterm_pid" --class XTerm 2>/dev/null); do
      map=$(xwininfo -id "$wid" 2>/dev/null | awk '/Map State:/ { print $3 }') || continue
      [ "$map" = IsUnMapped ] || continue
      state=$(xprop -id "$wid" WM_STATE 2>/dev/null) || continue
      # Before any window manager starts, WM_STATE does not exist as an atom at all.
      case "$state" in *"not found"*|*"no such atom"*) ;; *) continue ;; esac
      hex=$(printf '0x%x' "$wid")
      clients=$(xprop -root _NET_CLIENT_LIST 2>/dev/null | tr 'A-F' 'a-f') || continue
      case " $clients " in *" $hex"*|*" $hex,"*) continue ;; esac
      xdotool windowmap "$wid" >/dev/null 2>&1 || true
    done
  done
}
recover_terminal </dev/null >/dev/null 2>&1 &
shutdown() {
  /usr/local/bin/hyperbot-desktop-control shutdown || true
  kill "$mcp_host" "$browser_host" "$window_manager" "$display_pid" 2>/dev/null || true
  [ -n "$wallpaper_pid" ] && kill "$wallpaper_pid" 2>/dev/null
  exit 0
}
trap shutdown INT TERM
wait -n "$display_pid" "$mcp_host"
