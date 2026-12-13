# Radio Streams

Save radio show archives from [Spinitron](https://spinitron.com) stations and WUMB into your music
library, so Lyrion (LMS) can play them like albums. Also includes a script that plays the latest
KBCS [**Road Songs**](https://www.kbcs.fm/programs/road-songs/) archive directly on a LinkPlay
speaker (WiiM or Isetta).

---

## Download shows for Lyrion

`radio-download.js` reads [shows.json](shows.json) and saves every archived episode it doesn't
already have:

```
~/Documents/Music/Radio/
  Road Songs/
    cover.jpg                    show artwork, saved once
    Road Songs.m3u               every episode, newest first
    2026-11-03 Road Songs.m4a    the 2-hour episode
    2026-11-03 Road Songs.json   its playlist
```

In Lyrion, each show appears in two ways:

- **Playlists → Road Songs:** every episode, newest first. This is the one to favorite. The script
  rewrites it on every run from whatever `.m4a` files are in the folder.
- **Albums → Road Songs:** the same episodes as tracks titled by date, oldest first. Lyrion always
  sorts album tracks this way.

- The audio is copied from the archive stream without re-encoding, and cut at the end of the
  show's time slot. The archive itself keeps running into the following programs.
- Each `.m4a` is tagged: title `2026-11-03`, album `Road Songs`, artist and album artist
  `KBCS Road Songs`, genre `Radio`, comment with the DJ. The playlist is also stored in the **lyrics** tag as
  time-synced lyrics (LRC: `[63:00]10:03 PM  Artist – Title`), so Material's track info highlights
  the current song and scrolls along. Spinitron logs songs to the minute, so the highlight can
  move up to about a minute before the actual song change.
- The `.json` holds the station, show, date, DJ, time slot, archive and playlist URLs, and each
  song's logged time, artist, title, album and label.
- **To drop an episode,** delete its `.m4a` and `.json`. It leaves the playlist on the next run. Spinitron only keeps about two weeks of
  archives, so it won't be downloaded again once it has aged out.

```bash
node radio-download.js            # download new episodes (needs: brew install ffmpeg)
node radio-download.js --dry-run  # list what would be downloaded
node radio-download.js --rescan   # also ask Lyrion (LMS_HOST) to rescan
```

`RADIO_DIR` changes the output folder, and `LMS_HOST` the Lyrion server (default `192.168.4.38:9000`).

### Adding a show

Add it to `shows.json`. Two kinds of show are supported:

```json
[
	{ "name": "Road Songs", "spinitron": "https://widgets.spinitron.com/KBCS/show/221692/Road-Songs" },
	{ "name": "Highway 61 Revisited", "wumb": "Highway 61 Revisited" }
]
```

- **Spinitron stations** (KBCS and many others): give the show's Spinitron page. The station
  name, time zone, archive location and cover art are read from that page.
- **WUMB weekend shows:** give the show name exactly as the
  [weekend archives](https://toc.wumb.org/cgi-bin/archive/wumbweekendarchives.pl) page lists it.
  Each show is archived there as one-hour files, which are joined into one episode without
  re-encoding. Songs come from WUMB's [playlist archives](https://wumb.org/playlist-archives/),
  matched to the show's hours. Some shows, like Americanarama, have no songs logged. The archive
  has no artwork, so drop your own `cover.jpg` into the show folder. WUMB keeps about three
  weekends. Episodes are downloaded the day after they air (Boston time), once all their hours
  are in the archive.

### Run it automatically

```bash
cp launchd/com.photocurio.radio-download.plist ~/Library/LaunchAgents/
launchctl load ~/Library/LaunchAgents/com.photocurio.radio-download.plist
```

This runs daily at 9:00 AM, or when the Mac next wakes, and logs to `~/Library/Logs/radio-download.log`.
It loads nvm first, so it uses your default Node version. If the log says "Operation not permitted",
allow `node` to access the Documents folder under
**System Settings → Privacy & Security → Files and Folders**.

```bash
launchctl kickstart gui/$(id -u)/com.photocurio.radio-download   # run it now
launchctl bootout gui/$(id -u)/com.photocurio.radio-download      # uninstall
```

---

## Rescan Lyrion automatically

Lyrion 9 has no working "rescan on change" setting, so [pi/](pi/) has a small watcher for the
Lyrion server. When anything in `/mnt/music` changes, it waits until nothing has changed for 60
seconds, then asks Lyrion for one rescan. A sync of many files triggers one rescan, and if a scan
is already running, Lyrion queues the request, so scans never overlap.

Copy `pi/lms-autorescan.sh` and `pi/lms-autorescan.service` to the Pi, then on the Pi:

```bash
sudo apt install inotify-tools
sudo install -m 755 lms-autorescan.sh /usr/local/bin/
sudo install -m 644 lms-autorescan.service /etc/systemd/system/
sudo systemctl enable --now lms-autorescan
```

```bash
journalctl -u lms-autorescan -f    # watch it work
```

---

## Play the latest Road Songs on a LinkPlay speaker

For speakers that aren't Lyrion players. This sends the newest episode's archive stream straight
to the speaker's HTTP API.

```bash
./play-roadsongs.sh isetta   # or: wiim
```

The stream URL comes from the newest `.json` in `Music/Radio/Road Songs/`, so `radio-download.js`
needs to have run at least once. The speaker IPs are set at the top of the script (currently
WiiM `192.168.4.41`, Isetta `192.168.4.43`). Update them if your router gives the speakers new addresses.

---

## Requirements

- **Node.js** 18 or newer (no npm packages needed)
- **ffmpeg** for downloading (`brew install ffmpeg`)
- **jq** for `play-roadsongs.sh` (included with macOS)
- Speakers and the Lyrion server on the same local network
