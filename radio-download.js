"use strict"

/**
 * Downloads archived episodes of the radio shows listed in shows.json into the
 * music folder, one file per episode. Shows can come from any Spinitron station
 * ("spinitron": show page URL) or from WUMB's weekend archives ("wumb": the show
 * name as that page lists it).
 *
 *   ~/Documents/Music/Radio/Road Songs/
 *     cover.jpg                    show artwork, saved once
 *     Road Songs.m3u               every episode, newest first (rewritten each run)
 *     2026-11-03 Road Songs.m4a    the episode: album "Road Songs", title "2026-11-03",
 *                                  with the playlist as lyrics
 *     2026-11-03 Road Songs.json   the playlist as data
 *
 * Episodes whose .m4a already exists are skipped. To drop an episode, delete its
 * .m4a and .json. The stations only keep two to three weeks of archives, so
 * deleted episodes are not downloaded again once they age out.
 *
 * Usage:
 *   node radio-download.js            download any new episodes
 *   node radio-download.js --dry-run  list what would be downloaded
 *   node radio-download.js --rescan   ask Lyrion to rescan afterwards
 *
 * Environment:
 *   RADIO_DIR  output folder (default ~/Documents/Music/Radio)
 *   LMS_HOST   Lyrion server for --rescan (default 192.168.4.38:9000)
 *   FFMPEG     path to ffmpeg (default: found on PATH or in Homebrew)
 */

const fs = require( "fs" )
const os = require( "os" )
const path = require( "path" )
const { spawnSync } = require( "child_process" )

const SHOWS_FILE = path.join( __dirname, "shows.json" )
const OUT_ROOT = process.env.RADIO_DIR || path.join( os.homedir(), "Documents", "Music", "Radio" )
const LMS_HOST = process.env.LMS_HOST || "192.168.4.38:9000"
const DRY_RUN = process.argv.includes( "--dry-run" )
const RESCAN = process.argv.includes( "--rescan" )

/** @param {string} url */
async function fetchText ( url ) {
	const res = await fetch( url )
	if ( !res.ok ) throw new Error( "HTTP " + res.status + " for " + url )
	return res.text()
}

/** @param {string} s */
function decodeEntities ( s ) {
	return s
		.replace( /&#(\d+);/g, function ( _, n ) { return String.fromCharCode( Number( n ) ) } )
		.replace( /&#x([0-9a-f]+);/gi, function ( _, n ) { return String.fromCharCode( parseInt( n, 16 ) ) } )
		.replace( /&nbsp;/g, " " ).replace( /&quot;/g, "\"" ).replace( /&apos;/g, "'" )
		.replace( /&lt;/g, "<" ).replace( /&gt;/g, ">" ).replace( /&amp;/g, "&" )
}

/** @param {string} s */
function stripTags ( s ) {
	return decodeEntities( s.replace( /<[^>]*>/g, "" ) ).trim()
}

/**
 * The station settings Spinitron's archive player uses: station name, time zone
 * and where the archive streams live.
 * @param {string} html
 */
function parsePlayerConfig ( html ) {
	const m = html.match( /ark2Player\([^,]+,\s*(\{[^}]*\})\s*\)/ )
	if ( !m ) throw new Error( "Archive player settings not found on the show page" )
	const c = JSON.parse( m[1] )
	return { station: c.stationName, timeZone: c.timeZone, hlsBase: c.hlsBaseUrl }
}

/**
 * Episodes on the show page that still have an archive.
 * @param {string} html @param {string} site
 */
function parseEpisodes ( html, site ) {
	return html.split( "<div class=\"list-item\"" ).slice( 1 ).map( function ( chunk ) {
		const ark = chunk.match( /data-ark-start=['"]([^'"]+)['"]/ )
		const pl = chunk.match( /href="(\/[^"]+\/pl\/\d+\/[^"]*)"/ )
		const dj = chunk.match( /class="dj"><span>([^<]+)</ )
		if ( !ark || !pl ) return null
		return { ark: ark[1], playlistUrl: site + pl[1], dj: dj ? decodeEntities( dj[1] ).trim() : "" }
	} ).filter( Boolean )
}

/**
 * Songs on a playlist page.
 * @param {string} html
 */
function parseSpins ( html ) {
	return html.split( "<tr id=\"sp-" ).slice( 1 ).map( function ( chunk ) {
		const data = chunk.match( /data-spin="([^"]+)"/ )
		const time = chunk.match( /class="spin-time"><a [^>]*>([^<]+)</ )
		const label = chunk.match( /class="label">([\s\S]*?)<\/span>/ )
		if ( !data || !time ) return null
		const spin = JSON.parse( decodeEntities( data[1] ) )
		return {
			time: time[1].trim(),
			artist: spin.a || "",
			title: spin.s || "",
			album: spin.r || "",
			label: label ? stripTags( label[1] ) : ""
		}
	} ).filter( Boolean )
}

/**
 * The episode's time slot, e.g. { start: "9:00 PM", end: "11:00 PM" }.
 * @param {string} html
 */
function parseTimeslot ( html ) {
	const m = decodeEntities( html ).match( /class="timeslot"[\s\S]*?(\d{1,2}:\d\d\s*[AP]M)\s*[–-]\s*(\d{1,2}:\d\d\s*[AP]M)/i )
	return m ? { start: m[1], end: m[2] } : null
}

/**
 * "9:03 PM" -> minutes past midnight
 * @param {string} t
 */
function clockToMinutes ( t ) {
	const m = t.trim().match( /^(\d{1,2}):(\d\d)\s*([AP])M$/i )
	if ( !m ) throw new Error( "Unexpected time: " + t )
	return ( +m[1] % 12 + ( m[3].toUpperCase() === "P" ? 12 : 0 ) ) * 60 + +m[2]
}

/**
 * "20261104T050000Z" -> local date (YYYY-MM-DD) and clock time at the station.
 * @param {string} ark @param {string} timeZone
 */
function arkToLocal ( ark, timeZone ) {
	const m = ark.match( /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/ )
	if ( !m ) throw new Error( "Unexpected archive timestamp: " + ark )
	const d = new Date( Date.UTC( +m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6] ) )
	/** @type {Record<string,string>} */
	const p = {}
	new Intl.DateTimeFormat( "en-US", {
		timeZone, hourCycle: "h23",
		year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
	} ).formatToParts( d ).forEach( function ( x ) { p[x.type] = x.value } )
	return { date: p.year + "-" + p.month + "-" + p.day, minutes: +p.hour * 60 + +p.minute }
}

/**
 * Episode length in seconds: the time slot, or 5 minutes after the last song.
 * The archive keeps running into the next programs, so the download stops here.
 * @param {{start:string,end:string}|null} slot @param {{time:string}[]} spins @param {number} startMinutes
 */
function episodeSeconds ( slot, spins, startMinutes ) {
	const end = slot ? clockToMinutes( slot.end ) : clockToMinutes( spins[spins.length - 1].time ) + 5
	let len = end - startMinutes
	if ( len <= 0 ) len += 1440 // show crosses midnight
	return len * 60
}

/**
 * The playlist as time-synced lyrics (LRC), stored in the file's lyrics tag.
 * Each line starts with the song's position in the episode, e.g. [63:00], so
 * Material highlights the current song and scrolls with playback. Positions
 * come from Spinitron's logged times, so they are only accurate to the minute.
 * Works from the saved .json alone, so existing episodes can be retagged.
 * @param {any} ep
 */
function playlistText ( ep ) {
	const head = ep.station + " " + ep.show + " · " + ep.date + ( ep.dj ? " · " + ep.dj : "" )
	const start = ep.start ? clockToMinutes( ep.start ) : ( ep.tracks.length ? clockToMinutes( ep.tracks[0].time ) : 0 )
	let prev = 0
	return [ "[0:00]" + head ].concat( ep.tracks.map( function ( /** @type {any} */ t ) {
		let m = clockToMinutes( t.time ) - start
		if ( m < -720 ) m += 1440 // show crosses midnight
		prev = Math.max( prev, m ) // LRC times must never go backwards
		return "[" + prev + ":00]" + t.time + "  " + t.artist + " – " + t.title
	} ) ).join( "\n" )
}

/** @param {string} s */
function safeName ( s ) {
	return s.replace( /[\/\\:*?"<>|]+/g, "-" ).replace( /\s+/g, " " ).trim()
}

function findFfmpeg () {
	const candidates = [ process.env.FFMPEG, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg" ]
	for ( const c of candidates ) {
		if ( c && spawnSync( c, [ "-version" ], { stdio: "ignore" } ).status === 0 ) return c
	}
	throw new Error( "ffmpeg not found. Install it with: brew install ffmpeg" )
}

/**
 * Length of an audio file in seconds, read from ffmpeg's report.
 * @param {string} ffmpeg @param {string} file
 */
function audioSeconds ( ffmpeg, file ) {
	const r = spawnSync( ffmpeg, [ "-hide_banner", "-i", file ], { encoding: "utf8" } )
	const m = ( r.stderr || "" ).match( /Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/ )
	return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0
}

/**
 * Downloads the episode into a temporary file, then moves it into place, so a
 * failed run never leaves a partial episode in the music folder. A download
 * that ends early (a dropped connection can look like the end of the audio to
 * ffmpeg) is rejected, so the next run tries again.
 * @param {string} ffmpeg @param {any} ep @param {string} dest
 */
async function downloadEpisode ( ffmpeg, ep, dest ) {
	const work = fs.mkdtempSync( path.join( os.tmpdir(), "radio-" ) )
	const tmp = path.join( work, "episode.m4a" )
	try {
		// The archive address comes from Spinitron's page, so ffmpeg may only
		// fetch it over HTTPS (no local files or other protocols).
		const input = ep.audioUrls ? await wumbInput( ep.audioUrls, work )
			: [ "-protocol_whitelist", "https,tls,tcp,crypto", "-i", ep.archiveUrl, "-t", String( ep.seconds ) ]
		// Each show is one album, and each episode a track titled with its date.
		const r = spawnSync( ffmpeg, [
			"-hide_banner", "-loglevel", "error", "-y"
		].concat( input, [
			"-vn", "-c:a", "copy", "-map_metadata", "-1",
			"-metadata", "title=" + ep.date,
			"-metadata", "album=" + ep.show,
			"-metadata", "artist=" + ep.station + " " + ep.show,
			"-metadata", "album_artist=" + ep.station + " " + ep.show,
			"-metadata", "date=" + ep.date,
			"-metadata", "genre=Radio",
			"-metadata", "comment=" + ( ep.dj ? "With " + ep.dj : ep.station ),
			"-metadata", "lyrics=" + playlistText( ep ),
			"-movflags", "+faststart", "-f", "mp4", tmp
		] ), { stdio: "inherit" } )
		if ( r.status !== 0 ) throw new Error( "ffmpeg failed for " + ( ep.archiveUrl || ep.audioUrls[0] ) )
		const got = audioSeconds( ffmpeg, tmp )
		if ( got < ep.seconds * 0.97 ) {
			throw new Error( "download ended early: " + Math.round( got / 60 ) + " of " + Math.round( ep.seconds / 60 ) + " min. Will retry on the next run." )
		}
		fs.copyFileSync( tmp, dest + ".part" )
		fs.renameSync( dest + ".part", dest )
	} finally {
		fs.rmSync( work, { recursive: true, force: true } )
	}
}

/**
 * Saves the show artwork as cover.jpg if the folder doesn't have one yet.
 * @param {string} html @param {string} site @param {string} dir
 */
async function saveCoverOnce ( html, site, dir ) {
	const dest = path.join( dir, "cover.jpg" )
	if ( fs.existsSync( dest ) ) return
	const m = html.match( /<img src="(\/images\/Show\/[^"?]+)/ )
	if ( !m ) return
	const res = await fetch( site + m[1] )
	if ( !res.ok ) return
	fs.writeFileSync( dest, Buffer.from( await res.arrayBuffer() ) )
	console.log( "🖼  Saved " + dest )
}

/**
 * Rewrites "<Show>.m3u" in the show folder, listing every episode there newest
 * first, so Lyrion has a playlist with the latest episode on top. Episodes
 * deleted by hand drop out on the next run. Only writes when the list changes.
 * @param {string} dir @param {string} showName
 */
function writePlaylist ( dir, showName ) {
	const dest = path.join( dir, safeName( showName ) + ".m3u" )
	const episodes = fs.readdirSync( dir ).filter( function ( f ) { return f.endsWith( ".m4a" ) } ).sort().reverse()
	const lines = [ "#EXTM3U" ]
	episodes.forEach( function ( f ) {
		const date = f.slice( 0, 10 )
		let seconds = -1
		try {
			seconds = JSON.parse( fs.readFileSync( path.join( dir, f.replace( /\.m4a$/, ".json" ) ), "utf8" ) ).seconds
		} catch ( e ) { /* no .json: length unknown */ }
		lines.push( "#EXTINF:" + seconds + "," + date, f )
	} )
	const m3u = lines.join( "\n" ) + "\n"
	if ( fs.existsSync( dest ) && fs.readFileSync( dest, "utf8" ) === m3u ) return
	fs.writeFileSync( dest, m3u, "utf8" )
	console.log( "   📝 " + path.basename( dest ) + ": " + episodes.length + " episode(s), newest first" )
}

async function rescan () {
	const res = await fetch( "http://" + LMS_HOST + "/jsonrpc.js", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify( { id: 1, method: "slim.request", params: [ "", [ "rescan" ] ] } )
	} )
	if ( !res.ok ) throw new Error( "Rescan request failed: HTTP " + res.status )
	console.log( "🔄 Asked Lyrion at " + LMS_HOST + " to rescan" )
}

/**
 * A Spinitron show: its station, and a loader for each archived episode.
 * @param {{name:string, spinitron:string}} show
 */
async function spinitronShow ( show ) {
	const site = new URL( show.spinitron ).origin
	const html = await fetchText( show.spinitron )
	const cfg = parsePlayerConfig( html )
	return {
		station: cfg.station,
		/** @param {string} dir */
		saveCover: function ( dir ) { return saveCoverOnce( html, site, dir ) },
		episodes: parseEpisodes( html, site ).map( function ( /** @type {any} */ e ) {
			const local = arkToLocal( e.ark, cfg.timeZone )
			return {
				date: local.date,
				load: async function () {
					const playlistHtml = await fetchText( e.playlistUrl )
					const tracks = parseSpins( playlistHtml )
					const slot = parseTimeslot( playlistHtml )
					return {
						station: cfg.station,
						show: show.name,
						date: local.date,
						dj: e.dj,
						start: slot ? slot.start : "",
						end: slot ? slot.end : "",
						seconds: tracks.length ? episodeSeconds( slot, tracks, local.minutes ) : 7200,
						archiveUrl: cfg.hlsBase + "/" + cfg.station + "-" + e.ark + "/index.m3u8",
						playlistUrl: e.playlistUrl,
						tracks
					}
				}
			}
		} )
	}
}

// ---- WUMB ---------------------------------------------------------------
// WUMB's weekend archive page lists each show as one-hour .aac files, e.g.
// "Highway 61 Revisited - Nov 28 8am" -> /aircheck/wumb/sat_nov_28_2026/8am.aac.
// Song lists come from wumb.org's playlist page, which shows one day at a time.

const WUMB_ARCHIVE = "https://toc.wumb.org/cgi-bin/archive/wumbweekendarchives.pl"
const WUMB_PLAYLISTS = "https://wumb.org/playlist-archives/"
const MONTHS = [ "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec" ]

/**
 * "12mid" -> 0, "8am" -> 8, "12noon" -> 12, "9pm" -> 21
 * @param {string} h
 */
function wumbHour ( h ) {
	if ( h === "12mid" ) return 0
	if ( h === "12noon" ) return 12
	const m = h.match( /^(\d{1,2})(am|pm)$/ )
	if ( !m ) throw new Error( "Unexpected WUMB hour: " + h )
	return +m[1] % 12 + ( m[2] === "pm" ? 12 : 0 )
}

/** @param {number} hour */
function hourToClock ( hour ) {
	return ( hour % 12 || 12 ) + ":00 " + ( hour < 12 || hour === 24 ? "AM" : "PM" )
}

/**
 * Every hour of every show on the weekend archive page, grouped into episodes.
 * @param {string} html
 * @returns {Map<string, {show:string, date:string, hours:{hour:number, url:string}[]}>}
 */
function parseWumbArchive ( html ) {
	const site = new URL( WUMB_ARCHIVE ).origin
	const episodes = new Map()
	const re = /<p>([^<]+?) - [A-Z][a-z]{2} \d{1,2} \w+<\/p>[\s\S]*?<source src="([^"]+)"/g
	for ( const m of html.matchAll( re ) ) {
		const f = m[2].match( /\/[a-z]{3}_([a-z]{3})_(\d{1,2})_(\d{4})\/(\w+)\.aac$/ )
		if ( !f ) continue
		const show = decodeEntities( m[1] ).trim()
		const date = f[3] + "-" + String( MONTHS.indexOf( f[1] ) + 1 ).padStart( 2, "0" ) + "-" + f[2].padStart( 2, "0" )
		const key = show + "|" + date
		if ( !episodes.has( key ) ) episodes.set( key, { show, date, hours: [] } )
		episodes.get( key ).hours.push( { hour: wumbHour( f[4] ), url: site + m[2] } )
	}
	episodes.forEach( function ( e ) { e.hours.sort( function ( a, b ) { return a.hour - b.hour } ) } )
	return episodes
}

/**
 * Every song WUMB played on a date (YYYY-MM-DD), oldest first. The playlist page
 * is a WordPress form, so this loads it, then posts it back with the date set.
 * @param {string} date
 */
async function wumbDayPlaylist ( date ) {
	const page = await fetchText( WUMB_PLAYLISTS )
	const form = page.match( /<form id="filter_playlists"[\s\S]*?<\/form>/ )
	if ( !form ) throw new Error( "Playlist form not found on " + WUMB_PLAYLISTS )
	const body = new URLSearchParams()
	let dateField = ""
	for ( const m of form[0].matchAll( /<input[^>]*type="hidden"[^>]*>/g ) ) {
		const name = m[0].match( /name="([^"]+)"/ )
		const value = m[0].match( /value="([^"]*)"/ )
		if ( !name ) continue
		body.append( decodeEntities( name[1] ), value ? decodeEntities( value[1] ) : "" )
		if ( value && /^\d{8}$/.test( value[1] ) ) dateField = decodeEntities( name[1] )
	}
	if ( !dateField ) throw new Error( "Date field not found in the WUMB playlist form" )
	body.set( dateField, date.replace( /-/g, "" ) )
	body.append( "playlists_search", "Search" )
	const action = new URL( decodeEntities( ( form[0].match( /action="([^"]+)"/ ) || [ "", WUMB_PLAYLISTS ] )[1] ), WUMB_PLAYLISTS )
	// Only ever post the form back to wumb.org itself.
	if ( action.origin !== new URL( WUMB_PLAYLISTS ).origin ) throw new Error( "Unexpected WUMB form address: " + action )
	const res = await fetch( action, { method: "POST", body } )
	if ( !res.ok ) throw new Error( "HTTP " + res.status + " for the WUMB playlist of " + date )
	const html = await res.text()
	return html.split( "class=\"playlist_grid_item\"" ).slice( 1 ).map( function ( chunk ) {
		const time = chunk.match( /playlist_item_date">([^<]+)</ )
		const artist = chunk.match( /playlist_item_artist">([^<]*)</ )
		const song = chunk.match( /playlist_item_song[^"]*">([^<]*)</ )
		if ( !time || !song ) return null
		const s = decodeEntities( song[1] ).trim().match( /^(.*?)(?: \(from (.*)\))?$/ ) || []
		return {
			time: time[1].trim().toUpperCase(),
			artist: artist ? decodeEntities( artist[1] ).replace( /\s+/g, " " ).trim() : "",
			title: s[1] || "",
			album: s[2] || "",
			label: ""
		}
	} ).filter( Boolean ).reverse()
}

/**
 * Downloads one file, resuming where it stopped if the connection drops.
 * WUMB's server sometimes resets connections partway through an hour.
 * @param {string} url @param {string} dest
 */
async function fetchToFile ( url, dest ) {
	let total = 0
	for ( let attempt = 1; attempt <= 6; attempt++ ) {
		const have = fs.existsSync( dest ) ? fs.statSync( dest ).size : 0
		if ( total && have >= total ) return
		try {
			const res = await fetch( url, { headers: have ? { Range: "bytes=" + have + "-" } : {} } )
			if ( res.status === 416 && total ) return
			if ( !res.ok ) throw new Error( "HTTP " + res.status )
			const resumed = res.status === 206
			const range = ( res.headers.get( "content-range" ) || "" ).match( /\/(\d+)$/ )
			total = range ? +range[1] : +( res.headers.get( "content-length" ) || 0 )
			const out = fs.createWriteStream( dest, { flags: resumed ? "a" : "w" } )
			try {
				for await ( const chunk of /** @type {any} */ ( res.body ) ) {
					if ( !out.write( chunk ) ) await new Promise( function ( r ) { out.once( "drain", r ) } )
				}
			} finally {
				await new Promise( function ( r ) { out.end( r ) } )
			}
			if ( !total || fs.statSync( dest ).size >= total ) return
		} catch ( /** @type {any} */ e ) {
			console.log( "      ↻ " + path.basename( url ) + ": " + ( e.cause ? e.cause.code || e.cause.message : e.message ) + ", retrying (" + attempt + ")" )
		}
		await new Promise( function ( r ) { setTimeout( r, attempt * 5000 ) } )
	}
	throw new Error( "could not download " + url )
}

/**
 * Downloads a show's hourly files, then builds the ffmpeg input that joins them in order.
 * @param {string[]} urls @param {string} work
 */
async function wumbInput ( urls, work ) {
	const files = []
	for ( let i = 0; i < urls.length; i++ ) {
		const f = path.join( work, "hour" + i + ".aac" )
		await fetchToFile( urls[i], f )
		files.push( f )
	}
	const list = path.join( work, "hours.txt" )
	fs.writeFileSync( list, files.map( function ( f ) { return "file '" + f + "'" } ).join( "\n" ) + "\n" )
	return [ "-f", "concat", "-safe", "0", "-i", list ]
}

/**
 * A WUMB weekend show: a loader for each episode on the archive page.
 * @param {{name:string, wumb:string}} show
 */
async function wumbShow ( show ) {
	const archive = parseWumbArchive( await fetchText( WUMB_ARCHIVE ) )
	// Skip today's episodes: a show still on the air has only some of its hours
	// in the archive so far. It is picked up complete on the next day's run.
	const today = new Intl.DateTimeFormat( "en-CA", { timeZone: "America/New_York" } ).format( new Date() )
	const mine = Array.from( archive.values() ).filter( function ( e ) { return e.show === show.wumb && e.date < today } )
	return {
		station: "WUMB",
		saveCover: async function () { /* the archive has no artwork: drop a cover.jpg in the folder */ },
		episodes: mine.sort( function ( a, b ) { return b.date < a.date ? -1 : 1 } ).map( function ( e ) {
			const first = e.hours[0].hour
			const last = e.hours[e.hours.length - 1].hour + 1
			return {
				date: e.date,
				load: async function () {
					const tracks = ( await wumbDayPlaylist( e.date ) ).filter( function ( t ) {
						const h = Math.floor( clockToMinutes( t.time ) / 60 )
						return h >= first && h < last
					} )
					return {
						station: "WUMB",
						show: show.name,
						date: e.date,
						dj: "",
						start: hourToClock( first ),
						end: hourToClock( last ),
						seconds: e.hours.length * 3600,
						audioUrls: e.hours.map( function ( h ) { return h.url } ),
						playlistUrl: WUMB_PLAYLISTS,
						tracks
					}
				}
			}
		} )
	}
}

// ---- Both sources ------------------------------------------------------

/**
 * @param {{name:string, spinitron?:string, wumb?:string}} show
 * @param {string} ffmpeg
 * @returns {Promise<number>} episodes added
 */
async function processShow ( show, ffmpeg ) {
	const src = show.wumb ? await wumbShow( /** @type {any} */ ( show ) ) : await spinitronShow( /** @type {any} */ ( show ) )
	const dir = path.join( OUT_ROOT, safeName( show.name ) )
	console.log( "📻 " + src.station + " " + show.name + ": " + src.episodes.length + " archived episode(s)" )

	if ( !DRY_RUN ) {
		fs.mkdirSync( dir, { recursive: true } )
		await src.saveCover( dir )
	}

	let added = 0
	for ( const e of src.episodes ) {
		const base = path.join( dir, e.date + " " + safeName( show.name ) )
		if ( fs.existsSync( base + ".m4a" ) ) {
			console.log( "   ✔︎ " + e.date + " already saved" )
			continue
		}

		/** @type {any} */
		const ep = await e.load()
		if ( DRY_RUN ) {
			console.log( "   ⬇︎ " + e.date + ": " + ep.tracks.length + " songs, " + ep.seconds / 60 + " min" + ( ep.dj ? ", " + ep.dj : "" ) )
			continue
		}

		console.log( "   ⬇️  Downloading " + e.date + " …" )
		await downloadEpisode( ffmpeg, ep, base + ".m4a" )
		fs.writeFileSync( base + ".json", JSON.stringify( ep, null, "\t" ) + "\n", "utf8" )
		console.log( "   ✅ " + path.basename( base ) + ".m4a + .json (" + ep.tracks.length + " songs)" )
		added++
	}
	if ( !DRY_RUN ) writePlaylist( dir, show.name )
	return added
}

async function main () {
	try {
		/** @type {{name:string, spinitron?:string, wumb?:string}[]} */
		const shows = JSON.parse( fs.readFileSync( SHOWS_FILE, "utf8" ) )
		const ffmpeg = DRY_RUN ? "" : findFfmpeg()

		let added = 0
		let failed = 0
		for ( const show of shows ) {
			try {
				added += await processShow( show, ffmpeg )
			} catch ( /** @type {any} */ err ) {
				console.error( "❌ " + show.name + ": " + ( err.message || err ) )
				failed++
			}
		}

		if ( RESCAN && added ) await rescan()
		if ( !DRY_RUN ) console.log( added ? "Done: " + added + " new episode(s) in " + OUT_ROOT : "No new episodes." )
		if ( failed ) process.exit( 1 )
	} catch ( /** @type {any} */ err ) {
		console.error( "Error:", err.message || err )
		process.exit( 1 )
	}
}

if ( require.main === module ) main()

module.exports = { playlistText }
