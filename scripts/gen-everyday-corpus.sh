#!/usr/bin/env bash
# Regenerates test-corpus/everyday with ffmpeg: chapters, lyrics, interlaced pictures, long files.
set -euo pipefail
cd "$(dirname "$0")/../test-corpus/everyday"
cat > meta.txt <<'M'
;FFMETADATA1
[CHAPTER]
TIMEBASE=1/1000
START=0
END=300000
title=Opening
[CHAPTER]
TIMEBASE=1/1000
START=300000
END=700000
title=Deuxième partie
[CHAPTER]
TIMEBASE=1/1000
START=700000
END=960000
title=終わり
M
S="sine=440:r=8000"
ffmpeg -nostdin -v error -y -f lavfi -i "$S" -i meta.txt -map 0 -map_metadata 1 -t 960 -ac 1 -c:a aac -b:a 8k -bitexact -f mp4 book.m4b
ffmpeg -nostdin -v error -y -f lavfi -i "$S" -i meta.txt -map 0 -map_metadata 1 -t 960 -ac 1 -c:a libmp3lame -b:a 8k -bitexact book.mp3
ffmpeg -nostdin -v error -y -f lavfi -i "$S" -i meta.txt -map 0 -map_metadata 1 -t 960 -ac 1 -c:a libopus -b:a 6k -bitexact book.opus
ffmpeg -nostdin -v error -y -f lavfi -i "testsrc2=size=64x48:rate=2" -f lavfi -i "$S" -i meta.txt -map 0 -map 1 -map_metadata 2 -t 960 -pix_fmt yuv420p -c:v libx264 -crf 51 -g 20 -c:a aac -b:a 8k -bitexact film.mkv
ffmpeg -nostdin -v error -y -f lavfi -i "sine=440:r=22050" -t 20 -ac 1 -c:a libmp3lame -b:a 24k -bitexact song.mp3
printf '[ar:Someone]\n[00:01.00]First line\n[00:04.50][00:12.00]The chorus\n[00:08.00]<00:08.00>Second <00:08.50>line\n[00:16.00]\n' > song.lrc
ffmpeg -nostdin -v error -y -f lavfi -i "testsrc2=size=160x120:rate=25" -t 20 -pix_fmt yuv420p -c:v libx264 -crf 45 -bitexact clip.mp4
cp song.lrc clip.lrc
# Two moments woven into each picture.
I="testsrc2=size=720x576:rate=50,tinterlace=interleave_top"
ffmpeg -nostdin -v error -y -f lavfi -i "$I" -t 4 -pix_fmt yuv420p -c:v libx264 -crf 34 -flags +ildct+ilme -x264opts tff=1 -bitexact interlaced.mp4
ffmpeg -nostdin -v error -y -f lavfi -i "$I" -t 4 -pix_fmt yuv420p -c:v mpeg2video -b:v 1500k -flags +ildct+ilme -bitexact -f vob interlaced.vob
ffmpeg -nostdin -v error -y -f lavfi -i "testsrc2=size=720x576:rate=25" -t 4 -pix_fmt yuv420p -c:v libx264 -crf 34 -bitexact progressive.mp4
rm meta.txt
