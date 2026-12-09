#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ] || [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "Usage (root): sh deploy/install.sh controller|agent CONFIG.json [TLS_DIR]" >&2
  exit 2
fi
role=$1
case "$role" in controller|agent) ;; *) echo "Invalid role: $role" >&2; exit 2 ;; esac
config=$2
tls=${3:-}
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)' || {
  echo "Install Node.js 22+ in /usr/local/bin or /usr/bin" >&2
  exit 1
}
node -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1]))' "$config"
account=barecluster-$role
confdir=/etc/bare-cluster-$role
if ! id "$account" >/dev/null 2>&1; then
  useradd --system --no-create-home --user-group --shell /usr/sbin/nologin "$account"
fi
install -d -m 0755 /opt/bare-cluster /opt/bare-cluster/src
install -m 0644 "$root/package.json" /opt/bare-cluster/package.json
install -m 0644 "$root/src/"*.js /opt/bare-cluster/src/
install -d -m 0750 -o root -g "$account" "$confdir"
install -m 0640 -o root -g "$account" "$config" "$confdir/$role.json"
if [ -n "$tls" ]; then
  for file in "$role.crt" "$role.key" ca.crt; do
    if [ -f "$tls/$file" ]; then
      install -m 0640 -o root -g "$account" "$tls/$file" "$confdir/$file"
    fi
  done
fi
install -m 0644 "$root/deploy/bare-cluster-$role.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable "bare-cluster-$role"
systemctl restart "bare-cluster-$role"
