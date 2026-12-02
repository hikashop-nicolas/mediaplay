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
gen mpeg1.mpg -c:v mpeg1video -b:v 300k -c:a mp2 -ar 44100 -b:a 64k -f mpeg
gen mpeg2.vob -c:v mpeg2video -b:v 300k -g 12 -c:a ac3 -ar 48000 -b:a 96k -f vob
gen mpeg2.mts -c:v mpeg2video -b:v 300k -g 12 -c:a mp2 -ar 44100 -b:a 64k -f mpegts
# Music over one still picture.
ffmpeg -nostdin -v error -y -f lavfi -i "testsrc2=size=160x120:rate=25:duration=0.04" -f lavfi -i "sine=440:r=48000" -t 12 -pix_fmt yuv420p -bitexact -c:v mpeg2video -b:v 300k -c:a mp2 -b:a 64k -f vob still.vob
# The clock restarts half way, as it does between recordings on a DVD.
cat mpeg2.vob mpeg2.vob > restart.vob
# One film cut at sector boundaries, as a DVD cuts it.
python3 -c "d=open('mpeg2.vob','rb').read();n=len(d)//2048//2*2048;open('VTS_01_1.VOB','wb').write(d[:n]);open('VTS_01_2.VOB','wb').write(d[n:])"
ffmpeg -nostdin -v error -y -f lavfi -i "sine=440:r=44100" -t 4 -bitexact -c:a wmav2 -b:a 48k tone.wma
# Named wrongly on purpose: an AVI called .mp4, an MP4 called .avi.
cp xvid-mp3.avi avi-named.mp4
ffmpeg -nostdin -v error -y -f lavfi -i "$V" -t 2 -pix_fmt yuv420p -bitexact -c:v libx264 -b:v 100k mp4-named.mp4 && mv mp4-named.mp4 mp4-named.avi
printf 'RIFF\x10\x00\x00\x00AVI LISTgarbage' > broken.avi
