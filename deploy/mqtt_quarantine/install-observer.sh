#!/bin/bash
# Run as root from the verified distribution. Keep the edge executor unchanged.
set -euo pipefail
cd "$(dirname "$0")"
unit=mb-mqtt-observer.service
test "$(stat -c '%u:%a' /etc/mb-mqtt-observer.password)" = "0:600"
network=$(sudo -n docker inspect --format '{{.HostConfig.NetworkMode}}' rabbitmq)
subnet=$(sudo -n docker network inspect --format '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' "$network" |
    python3 -c 'import ipaddress,sys
nets = [ipaddress.ip_network(line.strip()) for line in sys.stdin if line.strip()]
v4, = (n for n in nets if n.version == 4 and n.is_private)
print(v4)')
systemd-analyze verify "./$unit"
install -D -o root -g root -m 0644 collector.py /opt/mb-mqtt/collector.py
install -D -o root -g root -m 0644 "$unit" "/etc/systemd/system/$unit"
printf '[Service]\nIPAddressAllow=%s\n' "$subnet" |
    install -D -o root -g root -m 0644 /dev/stdin "/etc/systemd/system/$unit.d/40-broker-network.conf"
systemctl daemon-reload
systemctl restart "$unit"
systemctl is-active "$unit"
