#!/usr/bin/env bash
set -euo pipefail

: "${VANTA_MODULE_INSTALL_DIR:?VANTA_MODULE_INSTALL_DIR is required}"
: "${VANTA_MODULE_CURRENT_LINK:?VANTA_MODULE_CURRENT_LINK is required}"

service_user=vantamcpd-vision
home=/var/lib/vantamcpd-vision
data=/var/lib/vantamcpd/vision-inference
runtime=/run/vantamcpd-vision
image=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["image"]["reference"])' "$VANTA_MODULE_INSTALL_DIR/profiles.json" 2>/dev/null || true)

# VantaMCPd has already stopped and disabled vantamcpd-vision-inference.service and removed its unit file.
if command -v nft >/dev/null 2>&1; then
	nft delete table inet vantamcpd_vision 2>/dev/null || true
fi
rm -f -- /etc/vantamcpd/vision-inference.env /etc/vantamcpd/vision-inference.nft
rm -rf -- /etc/vantamcpd/vision-inference /etc/systemd/system/vantamcpd-vision-inference.service.d
systemctl daemon-reload 2>/dev/null || true

if id "$service_user" >/dev/null 2>&1; then
	if [ -d "$home" ]; then
		install -d -m 0755 -o "$service_user" -g "$service_user" "$runtime"
		install -d -m 0700 -o "$service_user" -g "$service_user" "$runtime/podman"
		(cd "$home" && runuser -u "$service_user" -- env HOME="$home" XDG_RUNTIME_DIR="$runtime/podman" \
			podman --cgroup-manager=cgroupfs rm -f --ignore vantamcpd-vision-inference >/dev/null 2>&1) || true
		if [ -n "$image" ]; then
			(cd "$home" && runuser -u "$service_user" -- env HOME="$home" XDG_RUNTIME_DIR="$runtime/podman" \
				podman --cgroup-manager=cgroupfs rmi -f "$image" >/dev/null 2>&1) || true
		fi
	fi
	# Podman leaves a pause process holding the user namespace; it must exit before userdel.
	pkill -KILL -u "$service_user" 2>/dev/null || true
	sleep 1
fi
rm -rf -- "$runtime" "$home"
if [ -f "$data/keep-models" ] && [ -d "$data/models" ]; then
	find "$data" -mindepth 1 -maxdepth 1 ! -name models ! -name keep-models -exec rm -rf -- {} +
else
	rm -rf -- "$data"
fi
rm -rf -- /var/lib/vantamcpd/module-reports/vision-inference
rm -f -- /var/lib/vantamcpd/gpu/vision-inference.json
rmdir /var/lib/vantamcpd/gpu 2>/dev/null || true
if [ -L "$VANTA_MODULE_CURRENT_LINK" ] && [ "$(readlink "$VANTA_MODULE_CURRENT_LINK")" = "$(basename "$VANTA_MODULE_INSTALL_DIR")" ]; then
	rm -f "$VANTA_MODULE_CURRENT_LINK"
fi
rm -rf "$VANTA_MODULE_INSTALL_DIR"
if id "$service_user" >/dev/null 2>&1; then
	userdel "$service_user" 2>/dev/null || true
fi
if getent group "$service_user" >/dev/null 2>&1; then
	groupdel "$service_user" 2>/dev/null || true
fi
