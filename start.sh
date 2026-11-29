#!/bin/sh
# Start ClipForge with the passcode stored in .passcode (if present).
cd "$(dirname "$0")"
[ -f .passcode ] && export PASSCODE="$(cat .passcode)"
exec node server.js
