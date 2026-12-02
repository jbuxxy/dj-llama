#!/usr/bin/env python3
"""CLI bridge exposing ytmusicapi's anonymous (no-login) playlist read as
JSON-over-stdout, one subprocess per call -- same contract as
spotify_bridge.py (see src/core/clients/spotify.ts for why that pattern
exists). YouTube Music has no simple public REST endpoint like Deezer's, but
ytmusicapi can browse a playlist anonymously as long as it's Public, so this
only wires up that one read-only, no-login capability: fetching a public
playlist's tracks by URL/ID.
"""
import argparse
import json
import re
import sys

from ytmusicapi import YTMusic
from ytmusicapi.exceptions import YTMusicServerError


class PlaylistNotFoundError(Exception):
    pass


def _thumbnail_url(thumbnails):
    """Largest of ytmusicapi's thumbnails list ([{url, width, height}, ...])."""
    if not thumbnails:
        return None
    url = max(thumbnails, key=lambda t: t.get("width") or 0).get("url")
    # Google image URLs end in a size ("=w120-h120-l90-rj"); ask for full-size
    # artwork instead of the tiny search thumbnail.
    return re.sub(r"=w\d+-h\d+", "=w1200-h1200", url) if url else url


def _parse_artist_track_title(title):
    """A fan-uploaded video's title conventionally reads "Artist - Track"
    (confirmed live against a real playlist, e.g. "Homegrown - Surfer
    Girl"). Splits on the first ' - ' only, since that's the separator this
    convention uses; a title with no ' - ' at all can't be parsed this way,
    so callers keep whatever they already had."""
    if " - " not in title:
        return None
    artist, track = title.split(" - ", 1)
    artist, track = artist.strip(), track.strip()
    if not artist or not track:
        return None
    return artist, track


def cmd_playlist(client, args):
    # get_playlist's own `limit` only controls whether continuation pages
    # beyond the first are fetched -- it always returns the first page (100
    # tracks) in full even when limit is smaller, so the cap has to be
    # re-applied here to actually bound the result (confirmed live: limit=5
    # against a 100+ track playlist still returned all 100).
    #
    # A missing/private/unlisted playlist doesn't raise a dedicated
    # ytmusicapi exception -- it fails as a raw KeyError deep in response
    # parsing (confirmed live against a nonexistent ID), so that's caught
    # here and turned into a clean, user-facing message instead of leaking
    # the internal response-traversal error.
    try:
        playlist = client.get_playlist(args.value, limit=args.max_tracks)
    except KeyError as exc:
        raise PlaylistNotFoundError(
            "Playlist not found -- make sure it's set to Public in YouTube Music."
        ) from exc
    tracks = []
    for t in playlist.get("tracks", []):
        if len(tracks) >= args.max_tracks:
            break
        artists = t.get("artists") or []
        if not artists or not t.get("videoId"):
            continue
        album = t.get("album")
        artist_name = artists[0]["name"]
        track_name = t["title"]
        # A fan-uploaded video's reported "artist" is really the uploader's
        # channel name, not a musician (e.g. "SkankinLozer") -- only a
        # canonical track (videoType MUSIC_VIDEO_TYPE_ATV) has a real artist
        # in that field. For anything else, the actual artist/track is
        # usually baked into the title instead; parse it out when possible
        # rather than importing the channel name as if it were the artist.
        if t.get("videoType") != "MUSIC_VIDEO_TYPE_ATV":
            parsed = _parse_artist_track_title(track_name)
            if parsed:
                artist_name, track_name = parsed
        tracks.append(
            {
                "artistName": artist_name,
                "trackName": track_name,
                "albumTitle": album["name"] if album else None,
                "coverUrl": _thumbnail_url(t.get("thumbnails")),
            }
        )
    return {
        "name": playlist.get("title"),
        "imageUrl": _thumbnail_url(playlist.get("thumbnails")),
        "tracks": tracks,
    }


def _song(t):
    # Search results give album as {name, id}; get_album's tracks give a bare title string.
    album = t.get("album") or {}
    if isinstance(album, str):
        album = {"name": album}
    return {
        "videoId": t.get("videoId"),
        "title": t.get("title"),
        "artists": [a["name"] for a in (t.get("artists") or []) if a.get("name")],
        "albumTitle": album.get("name"),
        "albumId": album.get("id"),
        "durationSeconds": t.get("duration_seconds"),
        "videoType": t.get("videoType"),
        "trackNumber": t.get("trackNumber"),
        "coverUrl": _thumbnail_url(t.get("thumbnails")),
    }


def cmd_search(client, args):
    """Song or album search for the built-in downloader's YouTube source
    (ported from lidatube: album search first, then songs)."""
    if args.kind == "albums":
        results = client.search(args.query, filter="albums", limit=args.limit)
        return {
            "albums": [
                {
                    "browseId": r.get("browseId"),
                    "title": r.get("title"),
                    "artists": [a["name"] for a in (r.get("artists") or []) if a.get("name")],
                    "year": r.get("year"),
                    "type": r.get("type"),
                    "coverUrl": _thumbnail_url(r.get("thumbnails")),
                }
                for r in results
                if r.get("browseId")
            ]
        }
    results = client.search(args.query, filter="songs", limit=args.limit)
    return {"songs": [_song(r) for r in results if r.get("videoId")]}


def cmd_album(client, args):
    album = client.get_album(args.value)
    tracks = []
    for i, t in enumerate(album.get("tracks") or []):
        song = _song(t)
        song["trackNumber"] = song.get("trackNumber") or i + 1
        song["albumTitle"] = album.get("title")
        tracks.append(song)
    return {
        "title": album.get("title"),
        "artists": [a["name"] for a in (album.get("artists") or []) if a.get("name")],
        "year": album.get("year"),
        "coverUrl": _thumbnail_url(album.get("thumbnails")),
        "tracks": tracks,
    }


def cmd_radio(client, args):
    """Songs like a song: YouTube Music's song radio (the "Up next" mix it
    builds from one track). The seed is found by song search; a seed that
    isn't the same song returns nothing rather than a radio for the wrong one."""
    if args.video_id:
        seed_id = args.video_id
    else:
        hits = client.search(args.query, filter="songs", limit=1)
        if not hits or not hits[0].get("videoId"):
            return {"seed": None, "songs": []}
        seed_id = hits[0]["videoId"]
    watch = client.get_watch_playlist(videoId=seed_id, radio=True, limit=args.limit)
    tracks = [_song(t) for t in (watch.get("tracks") or []) if t.get("videoId")]
    seed = tracks[0] if tracks and tracks[0]["videoId"] == seed_id else None
    return {
        "seed": seed,
        "songs": [t for t in tracks if t["videoId"] != seed_id][: args.limit],
    }


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)

    p_playlist = sub.add_parser("playlist")
    p_playlist.add_argument("value")
    p_playlist.add_argument("--max-tracks", type=int, default=500, dest="max_tracks")

    p_search = sub.add_parser("search")
    p_search.add_argument("query")
    p_search.add_argument("--kind", choices=["songs", "albums"], default="songs")
    p_search.add_argument("--limit", type=int, default=10)

    p_album = sub.add_parser("album")
    p_album.add_argument("value")

    p_radio = sub.add_parser("radio")
    p_radio.add_argument("query", nargs="?", default="")
    p_radio.add_argument("--video-id", dest="video_id")
    p_radio.add_argument("--limit", type=int, default=25)

    args = parser.parse_args()
    client = YTMusic()
    try:
        if args.command == "playlist":
            result = cmd_playlist(client, args)
        elif args.command == "search":
            result = cmd_search(client, args)
        elif args.command == "album":
            result = cmd_album(client, args)
        elif args.command == "radio":
            result = cmd_radio(client, args)
        else:
            raise ValueError(f"unknown command {args.command}")
    except (YTMusicServerError, PlaylistNotFoundError) as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        sys.exit(2)
    except Exception as exc:  # noqa: BLE001 -- broad by design, this is a CLI boundary
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        sys.exit(1)

    print(json.dumps(result))


if __name__ == "__main__":
    main()
