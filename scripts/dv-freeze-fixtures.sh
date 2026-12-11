#!/usr/bin/env bash
# Generates the device-render fixtures of the freeze slice (SPEC 6.4 and amendment B.2) into a NEW directory, so no
# MP4 has to be stored in the repository. Gate F-1 is normative over this recipe:
#
#   bash scripts/dv-freeze-fixtures.sh <new-output-directory>
#   bash scripts/dv-freeze-check.sh --f1 <new-output-directory>
#
# Writes clock.mp4, clock_rot.mp4, clock_short.mp4, clock_sparse.mp4, clock_opengop.mp4 (the five picture fixtures)
# and clock_audio_only.m4a (the audio-only input of RF-14d). Intermediates stay beside them.
#
# The overlay position is 12*(n-1), not the SPEC's 12*n: with the FFmpeg used for the reference preflight this is what
# puts the bar of file frame n at columns 12n..12n+39.
#
# Needs: ffmpeg (with libx264), ffprobe.
set -euo pipefail

dest=${1:?Usage: dv-freeze-fixtures.sh NEW_OUTPUT_DIRECTORY}
for tool in ffmpeg ffprobe; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 2; }
done
mkdir -- "$dest"

ff=(ffmpeg -nostdin -n -v error)
encode=(-threads 2 -c:v libx264 -crf 16 -g 30 -bf 2 -pix_fmt yuv420p -color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv -movflags +write_colr)
tag=(-c copy -bsf:v h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1 -color_primaries bt709 -color_trc bt709 -colorspace bt709 -movflags +write_colr)

# clock.mp4
"${ff[@]}" -f lavfi -i 'color=black:s=1280x720:r=30:d=3' \
  -f lavfi -i 'color=white:s=40x720:r=30:d=3' \
  -f lavfi -i 'aevalsrc=if(gte(t\,1.5)\,0.12*sin(2*PI*440*t)\,0):s=48000:d=3' \
  -filter_complex "[0:v]drawbox=x=0:y=0:w=160:h=90:c=red:t=fill[base];[base][1:v]overlay=x='12*(n-1)':y=0,scale=out_color_matrix=bt709:out_range=tv[v]" \
  -map '[v]' -map 2:a -shortest "${encode[@]}" -c:a aac -ac 2 -b:a 128k "$dest/clock-source.mp4"
"${ff[@]}" -i "$dest/clock-source.mp4" "${encode[@]}" -c:a copy "$dest/clock-encoded.mp4"
"${ff[@]}" -i "$dest/clock-encoded.mp4" "${tag[@]}" "$dest/clock.mp4"

# clock_rot.mp4: stored 720x1280 with 90 degree rotation metadata
"${ff[@]}" -i "$dest/clock.mp4" -vf 'transpose=1' "${encode[@]}" -c:a copy "$dest/clock-turned.mp4"
"${ff[@]}" -display_rotation 90 -i "$dest/clock-turned.mp4" "${tag[@]}" "$dest/clock_rot.mp4"

# clock_short.mp4 and clock_sparse.mp4
"${ff[@]}" -i "$dest/clock.mp4" -t 1 -an "${encode[@]}" "$dest/clock_short.mp4"
"${ff[@]}" -i "$dest/clock.mp4" -vf 'select=not(mod(n\,6))' -an -fps_mode vfr "${encode[@]}" "$dest/clock_sparse.mp4"

# clock_opengop.mp4: the exact open-GOP re-encode of .omc/artifacts/freeze-isolation-baseline.md ...
"${ff[@]}" -i "$dest/clock.mp4" -c:v libx264 \
  -x264-params open-gop=1:keyint=30:scenecut=0 -bf 3 -an "$dest/clock-opengop.mp4"
# ... then the AAC of clock.mp4 remuxed beside it, both streams copied.
"${ff[@]}" -i "$dest/clock-opengop.mp4" -i "$dest/clock.mp4" -map 0:v:0 -map 1:a:0 -c copy \
  -copyts -avoid_negative_ts disabled "$dest/clock_opengop.mp4"

video_packets() {
  ffprobe -v error -select_streams v:0 -show_entries packet=pts_time,dts_time -of csv=p=0 "$1"
}
before=$(video_packets "$dest/clock-opengop.mp4")
after=$(video_packets "$dest/clock_opengop.mp4")
if [ -z "$before" ] || [ "$before" != "$after" ]; then
  echo "clock_opengop.mp4: the remux changed the video PTS/DTS" >&2
  exit 1
fi

# Auxiliary: no video track.
"${ff[@]}" -i "$dest/clock.mp4" -vn -c:a copy "$dest/clock_audio_only.m4a"

# Informational: the video-only open-GOP file hashed to 19fb5e5f01c1ec6deead37424d46d0a508a095156b6fed5357c8710772af33c2
# on the preflight host. Another FFmpeg or x264 build may differ; F-1 decides.
if command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$dest"/clock*.mp4 "$dest/clock_audio_only.m4a"
fi
echo "fixtures written to $dest"
