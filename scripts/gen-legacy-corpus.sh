#!/usr/bin/env bash
# Regenerates test-corpus/legacy with ffmpeg: small AVI and WMV clips no browser opens.
set -euo pipefail
cd "$(dirname "$0")/../test-corpus/legacy"
V="testsrc2=size=160x120:rate=25"
A="sine=440:r=22050"
gen() { ffmpeg -nostdin -v error -y -f lavfi -i "$V" -f lavfi -i "$A" -t 4 -pix_fmt yuv420p -bitexact "${@:2}" "$1"; }
gen xvid-mp3.avi -c:v mpeg4 -vtag XVID -bf 2 -b:v 150k -c:a libmp3lame -b:a 32k
gen wmv2-wma.wmv -c:v wmv2 -b:v 150k -c:a wmav2 -b:a 32k
gen mjpeg-pcm.avi -c:v mjpeg -q:v 12 -pix_fmt yuvj420p -c:a pcm_u8 -ar 8000
ffmpeg -nostdin -v error -y -f lavfi -i "$V" -f lavfi -i "$A" -f lavfi -i "sine=880:r=22050" -t 4 -pix_fmt yuv420p -bitexact \
  -map 0 -map 1 -map 2 -c:v mpeg4 -vtag XVID -b:v 150k -c:a libmp3lame -b:a 32k two-audio.avi
ffmpeg -nostdin -v error -y -f lavfi -i "$V" -t 4 -pix_fmt yuv420p -bitexact -c:v mpeg4 -vtag DX50 -b:v 150k silent.avi
# Sound that starts late: the player must not wait for it.
ffmpeg -nostdin -v error -y -f lavfi -i "$V" -itsoffset 3 -f lavfi -i "$A" -t 4 -pix_fmt yuv420p -bitexact -c:v mpeg4 -vtag XVID -b:v 150k -c:a libmp3lame -b:a 32k late-audio.avi
# Named wrongly on purpose: an AVI called .mp4, an MP4 called .avi.
cp xvid-mp3.avi avi-named.mp4
ffmpeg -nostdin -v error -y -f lavfi -i "$V" -t 2 -pix_fmt yuv420p -bitexact -c:v libx264 -b:v 100k mp4-named.mp4 && mv mp4-named.mp4 mp4-named.avi
printf 'RIFF\x10\x00\x00\x00AVI LISTgarbage' > broken.avi
