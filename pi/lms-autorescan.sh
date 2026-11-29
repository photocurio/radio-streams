#!/bin/bash
# Asks Lyrion to rescan once the music folder has been quiet for a while.
# Runs on the Lyrion server (the Pi) as the lms-autorescan systemd service.
#
# Waiting for quiet means a sync that copies many files triggers one rescan,
# after the last file lands. If a scan is already running, Lyrion queues the
# request and runs it afterwards, so scans never overlap.
#
#   MUSIC_DIR  folder to watch          (default /mnt/music)
#   LMS        Lyrion server address    (default http://localhost:9000)
#   QUIET      seconds without changes  (default 60)
set -u

MUSIC_DIR="${MUSIC_DIR:-/mnt/music}"
LMS="${LMS:-http://localhost:9000}"
QUIET="${QUIET:-60}"

echo "Watching $MUSIC_DIR; rescanning after ${QUIET}s without changes"

# Hidden files (.DS_Store, sync temp files) are ignored.
inotifywait -m -r -q \
	-e close_write -e moved_to -e moved_from -e delete -e create \
	--exclude '/\.[^/]*$' \
	--format '%w%f' "$MUSIC_DIR" |
while read -r first; do
	# Keep reading until nothing new arrives for QUIET seconds.
	count=1
	while read -r -t "$QUIET" _; do count=$((count + 1)); done

	echo "$count change(s), starting with $first; asking Lyrion to rescan"
	curl -s -m 10 -o /dev/null "$LMS/jsonrpc.js" \
		-d '{"id":1,"method":"slim.request","params":["",["rescan"]]}' ||
		echo "Rescan request failed (is Lyrion running?)"
done
