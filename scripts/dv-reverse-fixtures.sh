#!/usr/bin/env bash
# Generate the SPEC §12.1 fixtures in a directory that does not yet exist.
# Usage: dv-reverse-fixtures.sh NEW_DIR [FREEZE_FIXTURE_DIR]
set -euo pipefail
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "usage: $0 NEW_DIR [FREEZE_FIXTURE_DIR]" >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
dest=$1
probe="${DV_REVERSE_LONGGOP_PROBE:-$here/../.omc/artifacts/reverse-native-probes/clock_longgop.mp4}"
for tool in ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 2; }
done

freeze=(clock.mp4 clock_rot.mp4 clock_short.mp4 clock_sparse.mp4 clock_opengop.mp4 clock_audio_only.m4a)
if [ "$#" -eq 2 ]; then
  for name in "${freeze[@]}"; do
    [ -f "$2/$name" ] || { echo "missing fixture: $2/$name" >&2; exit 2; }
  done
  mkdir -- "$dest"
  for name in "${freeze[@]}"; do cp -- "$2/$name" "$dest/$name"; done
else
  # Keep the freeze generator's intermediate files out of the device bundle.
  mkdir -- "$dest"
  work=$(mktemp -d "${TMPDIR:-/tmp}/dv-reverse.XXXXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  "$here/dv-freeze-fixtures.sh" "$work/freeze"
  for name in "${freeze[@]}"; do cp -- "$work/freeze/$name" "$dest/$name"; done
fi

dest=$(cd -- "$dest" && pwd)
ff=(ffmpeg -nostdin -n -v error -filter_complex_threads 2)
encode=(-c:v libx264 -threads 2 -crf 16 -pix_fmt yuv420p)
bt709=(-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv -movflags +write_colr)
source="$dest/clock.mp4"

"${ff[@]}" -i "$source" "${encode[@]}" -g 9999 -keyint_min 9999 -sc_threshold 0 -bf 2 \
  "${bt709[@]}" -c:a copy "$dest/clock_longgop.mp4"

"${ff[@]}" -i "$source" -f lavfi \
  -i 'aevalsrc=0.25*sin(2*PI*(300*t+500*t*t))|0.12*sin(2*PI*440*t):s=48000:d=3:c=stereo' \
  -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 192k "$dest/clock_chirp.mp4"

"${ff[@]}" -i "$source" -an -c:v copy \
  -bsf:v h264_metadata=colour_primaries=9:transfer_characteristics=18:matrix_coefficients=9 \
  -color_primaries bt2020 -color_trc arib-std-b67 -colorspace bt2020nc -movflags +write_colr "$dest/clock_hlgtag.mp4"

"${ff[@]}" -i "$source" -t 1 -an -vf scale=2560:1440 "${encode[@]}" "${bt709[@]}" "$dest/clock_1440.mp4"

# Overlay in 4:4:4 so x can advance by one pixel on odd frames as well.
"${ff[@]}" -f lavfi -i 'color=black:s=1920x1080:r=30:d=60' \
  -f lavfi -i 'color=white:s=40x1080:r=30:d=60' \
  -f lavfi -i 'aevalsrc=if(gte(t\,30)\,0.12*sin(2*PI*440*t)\,0):s=48000:d=60' \
  -filter_complex "[0:v][1:v]overlay=x='n-1':y=0:format=yuv444,scale=out_color_matrix=bt709:out_range=tv[v]" \
  -map '[v]' -map 2:a:0 "${encode[@]}" -g 60 -keyint_min 60 -sc_threshold 0 -bf 2 \
  "${bt709[@]}" -c:a aac -ac 2 -b:a 128k "$dest/clock60_1080.mp4"

# SPEC §12.3 uses the retained 12-second source as well as the generated 3-second fixture.
if [ -f "$probe" ]; then
  cp -- "$probe" "$dest/clock_longgop_12s.mp4"
else
  echo "RV-DV-14 requires the retained probe at $probe (or set DV_REVERSE_LONGGOP_PROBE)" >&2
fi
echo "fixtures written to $dest"
