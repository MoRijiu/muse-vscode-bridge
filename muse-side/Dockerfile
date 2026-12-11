# Muse-side helper CLI (bridge.py) as a container.
#
# Build:  docker build -t muse-bridge-muse-side muse-side/
# Use:    docker run --rm \
#           -e BRIDGE_RELAY_URL=https://bridge.example.com \
#           -e BRIDGE_MUSE_TOKEN=<muse-side token> \
#           muse-bridge-muse-side devices
#
# Configuration is environment-only, exactly like the bare script.
# BRIDGE_RELAY_IP is optional (pin the relay IP, keep TLS on the hostname).
# Note: the container covers the CLI only — the wake-up inbox hook stays
# on the Muse host, next to the agent it wakes.
FROM python:3-slim

COPY bin/bridge.py /usr/local/bin/bridge.py
RUN chmod +x /usr/local/bin/bridge.py

ENTRYPOINT ["python3", "/usr/local/bin/bridge.py"]
