import DeezerAPI, { normalizeForDeezerLookup } from '@server/api/deezer';
import FanartTvAPI from '@server/api/fanarttv';
import LidarrAPI from '@server/api/servarr/lidarr';
import type { LidarrAlbum } from '@server/api/servarr/lidarr';
import MusicBrainzAPI from '@server/api/musicbrainz';
import type {
  MusicBrainzArtist,
  MusicBrainzArtistCredit,
  MusicBrainzReleaseGroupSearchResult,
} from '@server/api/musicbrainz';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { isAuthenticated } from '@server/middleware/auth';
import { Router } from 'express';

/**
 * Music search/discover/request.
 *
 * Seerr's main request pipeline (Media/MediaRequest entities, the
 * approval queue, 4K duplicate handling, etc.) is built entirely around
 * TMDB movie/TV ids, so this intentionally does not try to bolt music onto
 * it. Instead this is the same "direct add" relationship Seerr already has
 * with Radarr/Sonarr at the API level: search MusicBrainz for an artist,
 * then ask the default Lidarr server to look that artist up (matched by
 * MusicBrainz id) and add+monitor it, which makes Lidarr itself go search
 * for and grab the albums. There's no Seerr-side request/approval record
 * for music -- "requested" status is always read live from Lidarr.
 */

const musicRoutes = Router();

// One shared instance for every route below, instead of a fresh
// `new MusicBrainzAPI()` per request. MusicBrainzAPI's 1-request/sec rate
// limit lives on the axios instance it wraps -- a limiter that's local to
// whichever MusicBrainzAPI object made the call, not global across this
// whole Seerr process. A fresh instance per request means a fresh,
// independent 1/sec budget each time, so several route calls firing close
// together (a search, then a click that chains /resolve into
// /resolve-album) could each burst their own request to musicbrainz.org at
// nearly the same moment -- well above the ~1/sec per IP MusicBrainz's own
// servers actually tolerate, which is exactly what was producing the
// intermittent 503s seen in practice. Reusing one instance means every
// MusicBrainz call this server makes, across every route and every
// request, queues through the same limiter.
const musicbrainz = new MusicBrainzAPI();

// Lidarr's own post-add pipeline for a brand-new artist (refresh metadata,
// download cover art, scan disk, then -- per Lidarr's own logs --
// "ArtistScannedHandler: performing post-add actions") finishes well after
// POST /artist itself returns, and well after this artist's album list
// first appears (what the retry loop above waits for) -- live-observed:
// setting monitored states right after that album list shows up still got
// silently reverted back to the artist's original addOptions a bit later,
// apparently by that slower pipeline re-applying them once it actually
// finishes. There's no API-visible signal for exactly when that finishes,
// so rather than guess a single delay, this re-applies the same fix-up
// (ensure the artist is monitored, unmonitor everything except the
// requested album, monitor + search that one album) a few more times on a
// short delay after the first, synchronous pass -- fire-and-forget, not
// blocking the response the person is waiting on.
async function applyAlbumOnlyMonitoring(
  lidarr: { api: LidarrAPI },
  artistId: number,
  albumMbid: string,
  { unmonitorOthers }: { unmonitorOthers: boolean }
): Promise<LidarrAlbum | undefined> {
  const lidarrArtist = await lidarr.api.getArtist(artistId);
  if (!lidarrArtist.monitored) {
    await lidarr.api.setArtistMonitored(lidarrArtist, true);
  }

  const albums = await lidarr.api.getAlbums(artistId);
  const album = albums.find((a) => a.foreignAlbumId === albumMbid);
  if (!album) {
    return undefined;
  }

  if (unmonitorOthers) {
    const otherAlbumIds = albums
      .filter((a) => a.id !== album.id)
      .map((a) => a.id);
    if (otherAlbumIds.length) {
      await lidarr.api.monitorAlbums(otherAlbumIds, false);
    }
  }

  await lidarr.api.monitorAlbums([album.id], true);
  await lidarr.api.searchAlbums([album.id]);

  // `album` was fetched (via getAlbums, above) before the monitorAlbums call
  // just above set it monitored -- returning it as-is would report its
  // stale pre-call monitored value to callers (scheduleAlbumMonitoringReassert
  // logs exactly this field to confirm the fix stuck), which would make a
  // real failure and a successful re-assert look identical in the logs. We
  // just set it true above, so reflect that here rather than re-fetching.
  return { ...album, monitored: true };
}

function scheduleAlbumMonitoringReassert(
  lidarr: { api: LidarrAPI },
  artistId: number,
  albumMbid: string,
  delayMs: number
) {
  setTimeout(() => {
    applyAlbumOnlyMonitoring(lidarr, artistId, albumMbid, {
      unmonitorOthers: true,
    })
      .then((album) => {
        logger.info('Album request: delayed re-assert of monitoring', {
          label: 'Music',
          artistId,
          albumMbid,
          delayMs,
          found: !!album,
          monitored: album?.monitored,
        });
      })
      .catch((e) => {
        logger.warn('Album request: delayed re-assert failed', {
          label: 'Music',
          artistId,
          albumMbid,
          delayMs,
          errorMessage: e.message,
        });
      });
  }, delayMs).unref();
}

// How many of an artist's MusicBrainz aliases (a former stage name, say) to
// give Lidarr's indexer search a turn under, beside its own canonical name.
// Lidarr's ReleaseSearchService only ever builds its query from the one
// name Lidarr itself has stored for an artist -- confirmed against Lidarr's
// own ArtistResource schema, there's no alias/alternate-name field on it at
// all -- so an artist indexers only recognize under an old name (Kanye West
// -> Ye) can come up completely empty under the current one, with no API
// lever to pass Lidarr a second name to try. Capped at 1: each pass means
// briefly renaming the artist and firing another full indexer search, and
// this already risks worsening indexer rate-limiting a single album
// request can trigger on its own (live-observed: Prowlarr 429s from just
// the canonical search's own retries).
const ALIAS_SEARCH_LIMIT = 1;

// How long to leave the artist renamed to an alias before reverting it --
// /command only queues the search and returns immediately, it doesn't wait
// for indexers to actually respond, so this is a guess at a reasonable
// window rather than a real completion signal (the same limitation
// scheduleAlbumMonitoringReassert's fixed delays above already live with).
const ALIAS_SEARCH_WINDOW_MS = 8_000;

// Gives Lidarr's indexer search a second try under one of the artist's
// MusicBrainz aliases, for an artist indexers may only recognize by a
// former or alternate name. Briefly renames the artist, fires the search,
// then renames it back once the search has had its window -- fire-and-
// forget, always run on a delay after the canonical search (plain
// searchAlbums, inside applyAlbumOnlyMonitoring) has already had its own
// turn, so the two searches don't contend for the exact same indexer
// window. Errors are logged, never surfaced to the person waiting on the
// original request -- this is a best-effort extra chance, not something
// the request should ever fail over.
async function searchAlbumUnderBestAlias(
  lidarr: { api: LidarrAPI },
  musicbrainz: MusicBrainzAPI,
  artistId: number,
  artistMbid: string,
  lidarrAlbumId: number
): Promise<void> {
  const aliases = await musicbrainz.getArtistAliases(artistMbid);
  if (!aliases.length) {
    return;
  }

  const artist = await lidarr.api.getArtist(artistId);
  const alias = aliases
    .filter((name) => name.toLowerCase() !== artist.artistName.toLowerCase())
    .slice(0, ALIAS_SEARCH_LIMIT)[0];

  if (!alias) {
    return;
  }

  const originalName = artist.artistName;

  try {
    await lidarr.api.renameArtist(artist, alias);
    logger.info(
      `Album request: searching under alias "${alias}" (normally "${originalName}")`,
      { label: 'Music', artistId, lidarrAlbumId, alias }
    );
    await lidarr.api.searchAlbums([lidarrAlbumId]);
  } finally {
    // Always try to revert, even if the rename or search above threw --
    // leaving the artist stuck under the alias name is worse than a failed
    // extra search pass.
    await new Promise((r) => setTimeout(r, ALIAS_SEARCH_WINDOW_MS));
    try {
      const current = await lidarr.api.getArtist(artistId);
      await lidarr.api.renameArtist(current, originalName);
    } catch (e) {
      logger.error(
        'Failed to revert artist name after an alias search pass -- it may still show the alias name in Lidarr until fixed manually',
        {
          label: 'Music',
          artistId,
          alias,
          originalName,
          errorMessage: e.message,
        }
      );
    }
  }
}

function scheduleAliasAlbumSearch(
  lidarr: { api: LidarrAPI },
  musicbrainz: MusicBrainzAPI,
  artistId: number,
  artistMbid: string,
  lidarrAlbumId: number,
  delayMs: number
) {
  setTimeout(() => {
    searchAlbumUnderBestAlias(
      lidarr,
      musicbrainz,
      artistId,
      artistMbid,
      lidarrAlbumId
    ).catch((e) => {
      logger.warn('Alias search pass failed to run', {
        label: 'Music',
        artistId,
        lidarrAlbumId,
        errorMessage: e.message,
      });
    });
  }, delayMs).unref();
}

function getDefaultLidarr() {
  const settings = getSettings();
  const lidarrSettings =
    settings.lidarr.find((l) => l.isDefault && !l.is4k) ?? settings.lidarr[0];

  if (!lidarrSettings) {
    return undefined;
  }

  return {
    settings: lidarrSettings,
    api: new LidarrAPI({
      apiKey: lidarrSettings.apiKey,
      url: LidarrAPI.buildUrl(lidarrSettings, '/api/v1'),
    }),
  };
}

// A failed or missing Fanart.tv lookup must never take down a search or
// artist page -- it's decoration, not data the rest of the response depends
// on. Every caller gets {} back instead of a rejected promise.
async function lookupArtistImages(
  fanarttv: FanartTvAPI,
  mbid: string
): Promise<{ thumbUrl?: string; backgroundUrl?: string }> {
  try {
    return await fanarttv.getArtistImages(mbid);
  } catch (e) {
    logger.warn('Failed to fetch Fanart.tv images for artist', {
      label: 'Music',
      mbid,
      errorMessage: e.message,
    });
    return {};
  }
}

// One candidate artist to show a card for, with the best-scoring reason it
// matched the query -- a direct artist-name hit, an album, or a song. The
// /search route below builds these directly from each source and fills in
// the rest (image, formatted fields) for the final response.
interface MusicSearchCandidate {
  artistId: string;
  artistName: string;
  score: number;
  matchType: 'artist' | 'album' | 'song';
  matchTitle?: string;
  // Deezer's popularity rank for the matched song (see the song-matching
  // fan-out in the /search route below). Undefined for a plain MusicBrainz
  // artist/album match, which has no such signal -- compareCandidates
  // treats its mere presence as outranking any MusicBrainz score.
  popularity?: number;
  // Full MusicBrainz artist detail (type/country/life-span/disambiguation).
  // Populated for a direct artist-name hit and for a song match whose
  // artist was already known from that same direct search; a plain album
  // match only ever has an artist-credit's id/name/disambiguation, and a
  // pending song match (see below) has none of this yet.
  artist?: MusicBrainzArtist;
  // True for a song match whose Deezer artist isn't one /search already
  // knew about from the plain artist-name search, so it has no MusicBrainz
  // id yet -- artistId is a synthetic `pending:<name>` placeholder in that
  // case, and resolveName carries the Deezer artist name the client
  // resolves against GET /music/resolve, on demand, only when the person
  // actually clicks into that card or hits Request (see that route for
  // why this is deferred rather than done here).
  pendingResolve?: boolean;
  resolveName?: string;
  // Deezer returns a direct, keyless HTTPS CDN photo URL for a track's
  // artist on every search -- no extra call, no MusicBrainz id required.
  // Used as the image for a "pending" song match (which has no mbid yet to
  // look Fanart.tv up by) and as a fallback for a resolved one when
  // Fanart.tv has nothing for that artist.
  fallbackImageUrl?: string;
  // The MusicBrainz release-group id for this candidate's album, when
  // known -- lets /request add/monitor just that one album in Lidarr
  // instead of the artist's whole discography. An album match already has
  // this for free straight out of MusicBrainz's release-group search; a
  // song match doesn't (Deezer's own album id isn't MusicBrainz's), so it
  // ships as "pending" instead (see pendingResolveAlbum below) and the
  // client resolves it lazily, the same way an unknown song's artist is
  // resolved via GET /music/resolve -- only on that card's click/Request,
  // via GET /music/resolve-album, and only after the artist itself is
  // resolved (a release-group search needs a real artist id to match
  // against).
  albumId?: string;
  pendingResolveAlbum?: boolean;
  resolveAlbumTitle?: string;
}

// The credited artist an album match should link back to and be
// requestable as -- the first artist-credit entry, same convention
// MusicBrainz's own web search uses for a multi-artist credit (a feat./
// collab still shows under its primary/first-listed artist).
function primaryCreditedArtist(
  credits: MusicBrainzArtistCredit[] | undefined
) {
  return credits?.[0]?.artist;
}

// Ranks candidates against each other, preferring a confirmed-popular
// Deezer match over MusicBrainz's own text-relevance score. MusicBrainz
// has no notion of fame, so a generic query ties many artists/albums at
// the same score; a Deezer `popularity` figure is a much stronger signal
// when it's there, but it's never required -- a candidate without one
// just falls back to its MusicBrainz score, exactly as before this existed.
function compareCandidates(
  a: MusicSearchCandidate,
  b: MusicSearchCandidate
): number {
  if (a.popularity !== undefined && b.popularity !== undefined) {
    return b.popularity - a.popularity;
  }
  if (a.popularity !== undefined) return -1;
  if (b.popularity !== undefined) return 1;
  return b.score - a.score;
}

// Keeps exactly one card per artist -- their single best candidate, by
// compareCandidates -- then returns them all in final display order.
function pickBestPerArtist(
  candidates: MusicSearchCandidate[]
): MusicSearchCandidate[] {
  const byArtistId = new Map<string, MusicSearchCandidate>();
  for (const candidate of candidates) {
    const existing = byArtistId.get(candidate.artistId);
    if (!existing || compareCandidates(candidate, existing) < 0) {
      byArtistId.set(candidate.artistId, candidate);
    }
  }
  return Array.from(byArtistId.values()).sort(compareCandidates);
}

musicRoutes.get('/search', async (req, res, next) => {
  const query = (req.query.query as string | undefined) ?? '';
  // Album/song matching below is opt-in via ?full=1, used only for a
  // deliberate, one-off search (Enter, the search icon, or a manual
  // refresh) -- never the default live, per-keystroke path. An earlier
  // version of this route fanned out to MusicBrainz's own recording search
  // on every full search, but MusicBrainz's search has no popularity
  // signal: a generic one-word title like "Homecoming" ties thousands of
  // recordings at the same relevance score (7,365, for that exact query),
  // so even MusicBrainz's own max page size (100) routinely missed a
  // well-known song for no reason related to relevance. Deezer's public
  // search (no API key, and it *does* rank by popularity) finds the right
  // song immediately, so song-matching below searches Deezer first and
  // resolves each matching artist to a MusicBrainz id afterwards -- the
  // one thing Deezer can't provide and Lidarr requires to request anything.
  const full = req.query.full === '1';

  try {
    const artists = await musicbrainz.searchArtists(query);

    const artistCandidates: MusicSearchCandidate[] = artists.map(
      (artist) => ({
        artistId: artist.id,
        artistName: artist.name,
        score: artist.score ?? 0,
        matchType: 'artist',
        artist,
      })
    );

    let candidates: MusicSearchCandidate[] = artistCandidates;

    if (full) {
      // Album matching stays MusicBrainz-only -- release-groups don't have
      // anywhere near the same tie problem as individual recordings (far
      // fewer albums than songs ever share an exact title), and it already
      // works well.
      const ALBUM_SEARCH_LIMIT = 100;
      const deezer = new DeezerAPI();
      // Each source is isolated with its own catch: a transient failure in
      // EITHER one (a MusicBrainz 503 under load, a Deezer timeout, etc.)
      // used to reject this whole Promise.all, which propagated up through
      // the route's try/catch and failed the ENTIRE /search response --
      // wiping out even the plain artist-name matches that had already
      // succeeded independently above. Now a failure here just means no
      // album/song matches from that one source this time, not no results
      // at all. This is what was actually behind "searching 'ye' returns
      // nothing, searching 'kanye' works" -- not an alias/ranking problem
      // (MusicBrainz already ranks the right artist top for both queries),
      // just bad luck on which query's request landed during a 503 streak.
      const [releaseGroups, deezerTracks] = await Promise.all([
        musicbrainz.searchReleaseGroups(query, ALBUM_SEARCH_LIMIT).catch((e) => {
          logger.warn(
            'Album matching unavailable for this search (MusicBrainz failure) -- continuing with artist/song matches only',
            { label: 'Music', errorMessage: e.message }
          );
          return [];
        }),
        deezer.searchTracks(query, 25).catch((e) => {
          logger.warn(
            'Song matching unavailable for this search (Deezer failure) -- continuing with artist/album matches only',
            { label: 'Music', errorMessage: e.message }
          );
          return [];
        }),
      ]);

      const albumCandidates: MusicSearchCandidate[] = [];
      for (const releaseGroup of releaseGroups) {
        const credited = primaryCreditedArtist(releaseGroup['artist-credit']);
        if (!credited) continue;
        albumCandidates.push({
          artistId: credited.id,
          artistName: credited.name,
          score: releaseGroup.score ?? 0,
          matchType: 'album',
          matchTitle: releaseGroup.title,
          albumId: releaseGroup.id,
        });
      }

      // Deezer's catalog found the right song in moments, ranked by actual
      // popularity, where MusicBrainz's text search -- buried in thousands
      // of same-named ties -- could not. Its artist ids aren't
      // MusicBrainz's, though, and Lidarr can only request by a MusicBrainz
      // id -- but that id is only actually needed once someone clicks into
      // an artist or hits Request, not to show the search results
      // themselves. So resolving it here, eagerly, for every song match
      // was pure wasted latency: a sequential, rate-limited MusicBrainz
      // call (~1/sec, shared across this whole request) per distinct
      // artist, live-measured at 7-9+ seconds for a single search. Instead,
      // a song candidate reuses the plain artist-name search's result for
      // free when it already covers that artist (no extra call at all),
      // and otherwise ships as "pending" -- shown immediately with Deezer's
      // own name, resolved to a MusicBrainz id lazily by the client (GET
      // /music/resolve, below) only on that one card's first click or
      // Request.
      const knownArtistsByName = new Map<string, MusicBrainzArtist>();
      for (const artist of artists) {
        knownArtistsByName.set(normalizeForDeezerLookup(artist.name), artist);
      }

      const bestTrackByArtist = new Map<
        string,
        (typeof deezerTracks)[number]
      >();
      for (const track of deezerTracks) {
        const key = normalizeForDeezerLookup(track.artist.name);
        const existing = bestTrackByArtist.get(key);
        if (!existing || track.rank > existing.rank) {
          bestTrackByArtist.set(key, track);
        }
      }

      const songCandidates: MusicSearchCandidate[] = [];
      for (const [key, track] of bestTrackByArtist) {
        const mbArtist = knownArtistsByName.get(key);
        const deezerImageUrl =
          track.artist.picture_medium ?? track.artist.picture_big;
        // A song match never has a MusicBrainz release-group id straight
        // from Deezer (its album.id is Deezer's own, unrelated id space) --
        // always "pending", resolved lazily via GET /music/resolve-album,
        // same deferred pattern as the artist id above. Unlike the artist
        // resolve, this one needs a real MusicBrainz artist id to search
        // release-groups against, so the client only calls it after the
        // artist itself is resolved.
        if (mbArtist) {
          songCandidates.push({
            artistId: mbArtist.id,
            artistName: mbArtist.name,
            score: mbArtist.score ?? 0,
            matchType: 'song',
            matchTitle: track.title,
            popularity: track.rank,
            artist: mbArtist,
            fallbackImageUrl: deezerImageUrl,
            pendingResolveAlbum: true,
            resolveAlbumTitle: track.album.title,
          });
        } else {
          songCandidates.push({
            artistId: `pending:${key}`,
            artistName: track.artist.name,
            score: 0,
            matchType: 'song',
            matchTitle: track.title,
            popularity: track.rank,
            pendingResolve: true,
            resolveName: track.artist.name,
            fallbackImageUrl: deezerImageUrl,
            pendingResolveAlbum: true,
            resolveAlbumTitle: track.album.title,
          });
        }
      }

      candidates = [
        ...artistCandidates,
        ...albumCandidates,
        ...songCandidates,
      ];
    }

    // Capped the same way searchArtists' own 20-result page was -- bounds
    // how many Fanart.tv lookups fan out below, and keeps the row to a
    // sensible length.
    const top = pickBestPerArtist(candidates).slice(0, 20);

    const fanarttv = new FanartTvAPI();
    const images: { thumbUrl?: string; backgroundUrl?: string }[] =
      fanarttv.hasApiKey
        ? await Promise.all(
            top.map((candidate) =>
              // A pending candidate has no real MusicBrainz id yet, and
              // Fanart.tv is keyed by one -- nothing to look up until the
              // client resolves it (see GET /music/resolve).
              candidate.pendingResolve
                ? Promise.resolve({})
                : lookupArtistImages(fanarttv, candidate.artistId)
            )
          )
        : top.map(() => ({}));

    return res.status(200).json({
      results: top.map((candidate, i) => ({
        mbid: candidate.pendingResolve ? null : candidate.artistId,
        name: candidate.artistName,
        type: candidate.artist?.type,
        disambiguation: candidate.artist?.disambiguation,
        country: candidate.artist?.country,
        imageUrl: images[i].thumbUrl ?? candidate.fallbackImageUrl,
        beginYear: candidate.artist?.['life-span']?.begin?.slice(0, 4),
        // Why this artist matched, for the UI to show as context (e.g.
        // "Album: Homecoming") when it wasn't their own name that matched.
        matchType: candidate.matchType,
        matchTitle: candidate.matchTitle,
        // See the pendingResolve field comment on MusicSearchCandidate --
        // the client resolves this to a real mbid (GET /music/resolve)
        // only if and when this particular card is clicked or requested.
        pendingResolve: !!candidate.pendingResolve,
        resolveName: candidate.resolveName,
        // See the albumId field comment on MusicSearchCandidate -- an album
        // match already carries its real MusicBrainz release-group id; a
        // song match carries none yet and the client resolves one (GET
        // /music/resolve-album) only if and when this card is clicked or
        // requested, same as pendingResolve/resolveName above.
        albumId: candidate.pendingResolveAlbum ? null : candidate.albumId,
        pendingResolveAlbum: !!candidate.pendingResolveAlbum,
        resolveAlbumTitle: candidate.resolveAlbumTitle,
      })),
    });
  } catch (e) {
    logger.error('Failed to search MusicBrainz', {
      label: 'Music',
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to search for artists' });
  }
});

// Resolves a plain artist name to a MusicBrainz id -- the other half of
// /search's "pending" song matches (see MusicSearchCandidate.pendingResolve
// above). Deliberately separate from /search itself: this is the one
// MusicBrainz call a pending card actually needs, done once, only for the
// specific card someone clicks into or requests, rather than eagerly for
// every song match /search returns.
musicRoutes.get('/resolve', async (req, res, next) => {
  const name = (req.query.name as string | undefined) ?? '';
  if (!name.trim()) {
    return next({
      status: 400,
      message: 'A name to resolve is required.',
    });
  }

  try {
    const results = await musicbrainz.searchArtists(name);
    const match = results[0];

    if (!match) {
      return next({
        status: 404,
        message: 'MusicBrainz has no artist matching that name.',
      });
    }

    return res.status(200).json({ mbid: match.id, name: match.name });
  } catch (e) {
    logger.error('Failed to resolve an artist name to a MusicBrainz id', {
      label: 'Music',
      name,
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to resolve artist' });
  }
});

// Resolves a (resolved) artist + a plain album title to a MusicBrainz
// release-group id -- the album-level counterpart to /resolve above, and
// the other half of /search's "pending" song matches' albumId (see
// MusicSearchCandidate.pendingResolveAlbum). Needs a real MusicBrainz
// artist id to narrow the release-group search to -- the client always
// resolves the artist first (see /resolve) when a song match's artist was
// also still pending.
musicRoutes.get('/resolve-album', async (req, res, next) => {
  const artistMbid = (req.query.artistMbid as string | undefined) ?? '';
  const title = (req.query.title as string | undefined) ?? '';
  if (!artistMbid.trim() || !title.trim()) {
    return next({
      status: 400,
      message: 'An artist MusicBrainz id and an album title are required.',
    });
  }

  try {
    // A generic album title can tie many artists' releases at the same
    // relevance score, same problem /search's song-matching exists to work
    // around -- so this doesn't just take MusicBrainz's top hit, it takes
    // the first result actually credited to the artist we already resolved.
    const RELEASE_GROUP_RESOLVE_LIMIT = 100;
    const releaseGroups = await musicbrainz.searchReleaseGroups(
      title,
      RELEASE_GROUP_RESOLVE_LIMIT
    );
    const match = releaseGroups.find((releaseGroup) =>
      (releaseGroup['artist-credit'] ?? []).some(
        (credit) => credit.artist.id === artistMbid
      )
    );

    if (!match) {
      return next({
        status: 404,
        message: "MusicBrainz has no release matching that artist's album.",
      });
    }

    return res.status(200).json({ albumId: match.id, title: match.title });
  } catch (e) {
    logger.error('Failed to resolve an album title to a MusicBrainz id', {
      label: 'Music',
      artistMbid,
      title,
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to resolve album' });
  }
});

musicRoutes.get<{ mbid: string }>('/artist/:mbid', async (req, res, next) => {
  try {
    const artist = await musicbrainz.getArtist(req.params.mbid);

    const fanarttv = new FanartTvAPI();
    const images = fanarttv.hasApiKey
      ? await lookupArtistImages(fanarttv, req.params.mbid)
      : {};

    let alreadyAdded = false;
    const lidarr = getDefaultLidarr();
    if (lidarr) {
      try {
        const existing = await lidarr.api.getArtists();
        alreadyAdded = existing.some(
          (a) => a.foreignArtistId === req.params.mbid
        );
      } catch (e) {
        // Don't fail the whole artist page just because the live Lidarr
        // status check failed -- the page still works, it just can't show
        // whether this artist has already been added.
        logger.warn('Failed to check Lidarr for an existing artist', {
          label: 'Music',
          errorMessage: e.message,
        });
      }
    }

    return res.status(200).json({
      mbid: artist.id,
      name: artist.name,
      disambiguation: artist.disambiguation,
      type: artist.type,
      country: artist.country,
      imageUrl: images.thumbUrl,
      backgroundUrl: images.backgroundUrl,
      beginYear: artist['life-span']?.begin?.slice(0, 4),
      endYear: artist['life-span']?.ended
        ? artist['life-span']?.end?.slice(0, 4)
        : undefined,
      // MusicBrainz's own community rating, 0-5. Sparse -- most artists have
      // no votes -- but real where it exists, unlike the search row (see
      // getArtist's inc=ratings: only a single-artist lookup can ask for it,
      // never the search endpoint, so this can't be added to /search too).
      rating: artist.rating?.value,
      ratingVotes: artist.rating?.['votes-count'],
      releaseGroups: (artist['release-groups'] ?? [])
        .filter((rg) => rg['primary-type'] === 'Album')
        .sort((a, b) =>
          (b['first-release-date'] ?? '').localeCompare(
            a['first-release-date'] ?? ''
          )
        )
        .map((rg) => ({
          id: rg.id,
          title: rg.title,
          firstReleaseDate: rg['first-release-date'],
        })),
      canRequest: !!lidarr,
      alreadyAdded,
    });
  } catch (e) {
    logger.error('Failed to retrieve MusicBrainz artist', {
      label: 'Music',
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to retrieve artist' });
  }
});

musicRoutes.post(
  '/request',
  isAuthenticated(Permission.REQUEST),
  async (req, res, next) => {
    const lidarr = getDefaultLidarr();

    if (!lidarr) {
      return next({
        status: 412,
        message: 'No Lidarr server is configured',
      });
    }

    // albumId (a MusicBrainz release-group id), when present, requests just
    // that one album instead of the artist's whole discography -- the
    // album/song request granularity described on MusicSearchCandidate
    // above. Omitted (the original behavior, unchanged below): request the
    // whole artist.
    const { mbid, albumId } = req.body as { mbid: string; albumId?: string };

    try {
      const lookup = await lidarr.api.lookupArtistByMbid(mbid);

      if (!lookup) {
        return next({
          status: 404,
          message: "Lidarr's metadata provider has no match for this artist",
        });
      }

      if (!albumId) {
        if (lookup.id) {
          // Already exists in Lidarr -- nothing to do, just report current state.
          return res.status(200).json({ alreadyAdded: true });
        }

        const metadataProfiles = await lidarr.api.getMetadataProfiles();

        const added = await lidarr.api.addArtist({
          artist: lookup,
          qualityProfileId: lidarr.settings.activeProfileId,
          metadataProfileId: metadataProfiles[0]?.id ?? 1,
          rootFolderPath: lidarr.settings.activeDirectory,
          tags: lidarr.settings.tags,
        });

        logger.info(`Requested artist "${added.artistName}" via Lidarr`, {
          label: 'Music',
          userId: req.user?.id,
        });

        return res.status(201).json({ alreadyAdded: false });
      }

      // Album/song request: get the artist into Lidarr's own database
      // without monitoring or grabbing anything yet if it isn't there
      // already -- an artist newly added for a single song shouldn't have
      // their entire discography searched for.
      let artistId = lookup.id;
      const isNewArtist = !artistId;
      if (!artistId) {
        const metadataProfiles = await lidarr.api.getMetadataProfiles();

        const added = await lidarr.api.addArtist({
          artist: lookup,
          qualityProfileId: lidarr.settings.activeProfileId,
          metadataProfileId: metadataProfiles[0]?.id ?? 1,
          rootFolderPath: lidarr.settings.activeDirectory,
          tags: lidarr.settings.tags,
          monitor: 'none',
          searchForMissingAlbums: false,
        });
        artistId = added.id;
      }

      // Lidarr populates a freshly-added artist's album list via its own
      // async metadata refresh, not synchronously within the POST /artist
      // call above -- calling getAlbums() immediately can come back empty
      // (live-observed: the very first request after adding a brand-new
      // artist 404'd here, then a same-second retry succeeded once
      // Lidarr's refresh had caught up). Poll briefly instead of making
      // the person click Request twice to get the same effect.
      const ALBUM_LIST_RETRY_DELAYS_MS = [0, 1000, 2000, 3000, 5000];
      let albums: LidarrAlbum[] = [];
      for (const delayMs of ALBUM_LIST_RETRY_DELAYS_MS) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        albums = await lidarr.api.getAlbums(artistId);
        if (albums.length) break;
      }

      const existingAlbum = albums.find((a) => a.foreignAlbumId === albumId);

      if (!existingAlbum) {
        return next({
          status: 404,
          message: "Lidarr's metadata provider has no match for this album",
        });
      }

      if (!isNewArtist && existingAlbum.monitored) {
        // Already monitored -- nothing to do, just report current state.
        return res.status(200).json({ alreadyAdded: true });
      }

      const album = await applyAlbumOnlyMonitoring(
        lidarr,
        artistId,
        albumId,
        { unmonitorOthers: isNewArtist }
      );

      if (!album) {
        return next({
          status: 404,
          message: "Lidarr's metadata provider has no match for this album",
        });
      }

      if (isNewArtist) {
        // The first, synchronous pass above can still lose a race against
        // Lidarr's own slower post-add pipeline (metadata refresh, cover
        // art, disk scan, then its "post-add actions" step) -- live-
        // observed reverting this same fix-up back to the artist's
        // original addOptions sometime after it finished. Re-apply it a
        // couple more times on a delay, well after the response the
        // person is waiting on.
        scheduleAlbumMonitoringReassert(lidarr, artistId, albumId, 20_000);
        scheduleAlbumMonitoringReassert(lidarr, artistId, albumId, 60_000);
      }

      // Give the artist's MusicBrainz aliases a turn too, on a delay so it
      // runs after the canonical search just triggered above (inside
      // applyAlbumOnlyMonitoring) has already gone out to indexers. Not
      // gated on isNewArtist -- an alias indexers recognize better than the
      // canonical name is just as relevant when requesting a new album for
      // an artist Lidarr already has.
      scheduleAliasAlbumSearch(lidarr, musicbrainz, artistId, mbid, album.id, 5_000);

      logger.info(
        `Requested album "${album.title}" by "${lookup.artistName}" via Lidarr`,
        { label: 'Music', userId: req.user?.id }
      );

      return res.status(201).json({ alreadyAdded: false });
    } catch (e) {
      logger.error('Failed to request artist/album via Lidarr', {
        label: 'Music',
        errorMessage: e.message,
      });
      next({ status: 500, message: 'Failed to add artist/album to Lidarr' });
    }
  }
);

export default musicRoutes;
