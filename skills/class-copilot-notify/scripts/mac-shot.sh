#!/bin/sh
# Class Copilot - WeChat screenshot helper (macOS)
# Usage: mac-shot.sh OUT.jpg ["x,y,w,h"] [MAXW]
# Captures the given screen region (or the whole screen), then downsamples so that width <= MAXW (default 1100)
# to save image tokens. If region is empty, tries to use the frontmost window via
# `screencapture -o -l` only when WECHAT_WID (window id) is set.
set -e

out="$1"
region="$2"
maxw="${3:-1100}"
if [ -z "$out" ]; then
  echo "usage: mac-shot.sh OUT.jpg [\"x,y,w,h\"] [MAXW]" >&2
  exit 1
fi

mkdir -p "$(dirname "$out")"

if [ -n "$WECHAT_WID" ]; then
  screencapture -x -o -l "$WECHAT_WID" -t jpg "$out"
elif [ -n "$region" ]; then
  screencapture -x -R"$region" -t jpg "$out"
else
  screencapture -x -t jpg "$out"
fi

w=$(sips -g pixelWidth "$out" | awk '/pixelWidth/{print $2}')
if [ -n "$w" ] && [ "$w" -gt "$maxw" ]; then
  sips --resampleWidth "$maxw" "$out" >/dev/null
fi

dims=$(sips -g pixelWidth -g pixelHeight "$out" | awk '/pixelWidth/{w=$2} /pixelHeight/{h=$2} END{printf "%sx%s", w, h}')
echo "OK $out $dims"
