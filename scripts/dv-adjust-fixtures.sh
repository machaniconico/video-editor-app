#!/usr/bin/env bash
# Generate the inputs for dv-export?set=adjust. Copy all four MP4s to Documents/dv-adjust.
set -euo pipefail

force=0
if [[ ${1:-} == --force ]]; then
  force=1
  shift
fi
if [[ $# != 1 || -z $1 || $1 == -* ]]; then
  echo "usage: $0 [--force] <dir>" >&2
  exit 2
fi
command -v ffmpeg >/dev/null 2>&1 || { echo "missing tool: ffmpeg" >&2; exit 2; }

mkdir -p -- "$1"
dest=$(cd -- "$1" && pwd)
files=(counter.mp4 tone_a.mp4 tone_b.mp4 short_video.mp4)
for file in "${files[@]}"; do
  if [[ -d $dest/$file || ( $force == 0 && ( -e $dest/$file || -L $dest/$file ) ) ]]; then
    echo "fixture already exists: $dest/$file" >&2
    exit 1
  fi
done
stage=$(mktemp -d "$dest/.dv-adjust.XXXXXX")
cleanup() {
  for file in "${files[@]}"; do rm -f -- "$stage/$file"; done
  rmdir -- "$stage"
}
trap cleanup EXIT

ff=(ffmpeg -nostdin -v error -n -filter_threads 1 -filter_complex_threads 1)
encode=(-c:v libx264 -threads:v 2 -crf 16 -pix_fmt yuv420p -g 30 -bf 3
  -x264-params b-adapt=0:scenecut=0 -color_primaries bt709 -color_trc bt709
  -colorspace bt709 -color_range tv -movflags +faststart+write_colr)
convert=scale=out_color_matrix=bt709:out_range=tv,format=yuv420p
video() {
  echo "color=c=$1:s=1280x720:r=30:d=$2,format=rgb24"
}

# Eight high-contrast bits (least significant first) encode n for automated checking.
# Keep the counter colors and geometry in sync with dv-adjust-check.sh.
counter='drawbox=x=64:y=80:w=528:h=80:c=black:t=fill,drawbox=x=640:y=200:w=320:h=160:c=0x3090b0:t=fill'
for ((bit = 0; bit < 8; bit++)); do
  counter+=",drawbox=x=$((80 + 64 * bit)):y=96:w=48:h=48:c=white:t=fill:enable='bitand(n,$((1 << bit)))'"
done

# Some FFmpeg builds (including Homebrew's core formula) omit drawtext. Draw
# the same decimal frame number with seven-segment digits on those builds.
filters=$(ffmpeg -hide_banner -filters 2>/dev/null)
font=
for candidate in '/System/Library/Fonts/Menlo.ttc' /usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf; do
  if [[ -f $candidate ]]; then
    font=$candidate
    break
  fi
done
if [[ -n $font && $filters == *' drawtext '* ]]; then
  counter+=",drawtext=fontfile=$font:text='%{n}':x=80:y=200:fontsize=80:fontcolor=white:box=1:boxcolor=black:boxborderw=8"
else
  counter+=',drawbox=x=64:y=192:w=244:h=108:c=black:t=fill'
  segment_digits=(02356789 01234789 013456789 0235689 0268 045689 2345689)
  segment_x=(8 48 48 8 0 0 8)
  segment_y=(0 8 48 88 48 8 44)
  segment_w=(40 8 8 40 8 8 40)
  segment_h=(8 36 36 8 36 36 8)
  for ((place = 0; place < 3; place++)); do
    for ((s = 0; s < 7; s++)); do
      mask=0
      digits=${segment_digits[s]}
      for ((i = 0; i < ${#digits}; i++)); do
        mask=$((mask | (1 << ${digits:i:1})))
      done
      counter+=",drawbox=x=$((80 + place * 72 + segment_x[s])):y=$((198 + segment_y[s])):w=${segment_w[s]}:h=${segment_h[s]}:c=white:t=fill:enable='bitand($mask,pow(2,mod(floor(n/$((10 ** (2 - place)))),10)))'"
    done
  done
fi
"${ff[@]}" -f lavfi -i "$(video 0x808080 8)" -vf "$counter,$convert" -an "${encode[@]}" "$stage/counter.mp4"

tone() {
  local file=$1 color=$2 frequency=$3 video_duration=$4
  "${ff[@]}" -f lavfi -i "$(video "$color" "$video_duration")" \
    -f lavfi -i "sine=frequency=$frequency:sample_rate=48000:duration=8" \
    -map 0:v:0 -map 1:a:0 -vf "drawbox=x=64:y=256:w=176:h=160:c=0x808080:t=fill,$convert" \
    "${encode[@]}" -c:a aac -ac 2 -b:a 128k "$stage/$file"
}
tone tone_a.mp4 0x204080 440 8
tone tone_b.mp4 0xc09040 880 8
tone short_video.mp4 0x204080 440 7.8

for file in "${files[@]}"; do
  if [[ $force == 1 ]]; then
    mv -f -- "$stage/$file" "$dest/$file"
  else
    # Publish the finished file without clobbering an input created during encoding.
    ln -- "$stage/$file" "$dest/$file"
  fi
  echo "$dest/$file"
done
