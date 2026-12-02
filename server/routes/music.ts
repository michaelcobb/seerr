import DeezerAPI, { normalizeForDeezerLookup } from '@server/api/deezer';
import FanartTvAPI from '@server/api/fanarttv';
import LidarrAPI from '@server/api/servarr/lidarr';
import MusicBrainzAPI from '@server/api/musicbrainz';
import type {
  MusicBrainzArtist,
  MusicBrainzArtistCredit,
  MusicBrainzReleaseGroupSearchResult,
  MusicBrainzRecordingSearchResult,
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
      message: e.message,
    });
    return {};
  }
}

// One candidate artist to show a card for, with the best-scoring reason it
// matched the query -- a direct artist-name hit, or one of their albums or
// songs. mergeMusicSearchResults produces these; the /search route below
// fills in the rest (image, formatted fields) for the final response.
interface MusicSearchCandidate {
  artistId: string;
  artistName: string;
  score: number;
  matchType: 'artist' | 'album' | 'song';
  matchTitle?: string;
  // Only ever populated from a direct artist hit -- a release-group/
  // recording's artist-credit carries just id/name/sort-name/
  // disambiguation, not type/country/life-span (see mergeMusicSearchResults).
  artist?: MusicBrainzArtist;
}

// The credited artist a release-group/recording match should link back to
// and be requestable as -- the first artist-credit entry, same convention
// MusicBrainz's own web search uses for a multi-artist credit (a feat./
// collab still shows under its primary/first-listed artist).
function primaryCreditedArtist(
  credits: MusicBrainzArtistCredit[] | undefined
) {
  return credits?.[0]?.artist;
}

/**
 * Merges MusicBrainz's three separate, independently-ranked search result
 * sets (artists, albums, songs) into one list of artist cards, each
 * labeled with whichever match -- its own name, an album, or a song -- was
 * the most relevant reason it showed up. An artist found through more than
 * one of these (e.g. an artist whose own name AND one of their albums both
 * match) gets exactly one card, keeping its single highest-scoring match.
 */
function mergeMusicSearchResults(
  artists: MusicBrainzArtist[],
  releaseGroups: MusicBrainzReleaseGroupSearchResult[],
  recordings: MusicBrainzRecordingSearchResult[]
): MusicSearchCandidate[] {
  const byArtistId = new Map<string, MusicSearchCandidate>();

  function consider(candidate: MusicSearchCandidate) {
    const existing = byArtistId.get(candidate.artistId);
    if (!existing || candidate.score > existing.score) {
      byArtistId.set(candidate.artistId, candidate);
    }
  }

  for (const artist of artists) {
    consider({
      artistId: artist.id,
      artistName: artist.name,
      score: artist.score ?? 0,
      matchType: 'artist',
      artist,
    });
  }

  for (const releaseGroup of releaseGroups) {
    const credited = primaryCreditedArtist(releaseGroup['artist-credit']);
    if (!credited) continue;
    consider({
      artistId: credited.id,
      artistName: credited.name,
      score: releaseGroup.score ?? 0,
      matchType: 'album',
      matchTitle: releaseGroup.title,
    });
  }

  for (const recording of recordings) {
    const credited = primaryCreditedArtist(recording['artist-credit']);
    if (!credited) continue;
    consider({
      artistId: credited.id,
      artistName: credited.name,
      score: recording.score ?? 0,
      matchType: 'song',
      matchTitle: recording.title,
    });
  }

  return Array.from(byArtistId.values()).sort((a, b) => b.score - a.score);
}

// Re-ranks merged candidates using Deezer's popularity-based `rank`
// (buildPopularityIndex in deezer.ts) as a tie-breaker ahead of
// MusicBrainz's own text-relevance score. MusicBrainz has no notion of
// fame, so for a generic query like "homecoming" dozens of candidates can
// tie on score; without this, which 20 survive the final slice is
// essentially arbitrary and can easily drop the one everyone actually
// means. A candidate Deezer can't confirm (no popularity hit) keeps its
// place in the plain by-score ordering -- this only ever promotes a
// confirmed-popular match, never demotes anything.
function applyPopularityBoost(
  candidates: MusicSearchCandidate[],
  popularity: {
    byTrack: Map<string, number>;
    byAlbum: Map<string, number>;
    byArtist: Map<string, number>;
  }
): MusicSearchCandidate[] {
  const withRank = candidates.map((candidate) => {
    const artistKey = normalizeForDeezerLookup(candidate.artistName);
    let rank: number | undefined;

    if (candidate.matchType === 'song' && candidate.matchTitle) {
      rank = popularity.byTrack.get(
        `${artistKey}|${normalizeForDeezerLookup(candidate.matchTitle)}`
      );
    } else if (candidate.matchType === 'album' && candidate.matchTitle) {
      rank = popularity.byAlbum.get(
        `${artistKey}|${normalizeForDeezerLookup(candidate.matchTitle)}`
      );
    } else {
      rank = popularity.byArtist.get(artistKey);
    }

    return { candidate, rank };
  });

  withRank.sort((a, b) => {
    // Both confirmed popular: more popular first.
    if (a.rank !== undefined && b.rank !== undefined) return b.rank - a.rank;
    // Only one confirmed popular: it wins outright, regardless of MB score.
    if (a.rank !== undefined) return -1;
    if (b.rank !== undefined) return 1;
    // Neither confirmed: fall back to MusicBrainz's own relevance score.
    return b.candidate.score - a.candidate.score;
  });

  return withRank.map(({ candidate }) => candidate);
}

musicRoutes.get('/search', async (req, res, next) => {
  const query = (req.query.query as string | undefined) ?? '';
  // Album/song matching (the release-group/recording fan-out below) is
  // opt-in via ?full=1, used only for a deliberate, one-off search (Enter,
  // the search icon, or a manual refresh) -- never the default live,
  // per-keystroke path. A prior version of this route always fanned out to
  // all three MusicBrainz endpoints on every call and was reverted after
  // live testing showed MusicBrainz's own search-server throttling kicking
  // in hard under that volume (sustained 503s across all three endpoints,
  // including on a cold first search). Gating it behind an explicit,
  // infrequent trigger keeps the default path exactly as before (one
  // MusicBrainz call per search) while still allowing a deeper search when
  // a person actually commits to one.
  const full = req.query.full === '1';

  try {
    const musicbrainz = new MusicBrainzAPI();
    let artists: MusicBrainzArtist[] = [];
    let releaseGroups: MusicBrainzReleaseGroupSearchResult[] = [];
    let recordings: MusicBrainzRecordingSearchResult[] = [];
    // byTrack/byAlbum/byArtist all empty when not a full search, or when
    // Deezer has nothing -- applyPopularityBoost then just falls back to
    // MusicBrainz's own score ordering, same as before this existed.
    let popularity: Awaited<ReturnType<DeezerAPI['buildPopularityIndex']>> = {
      byTrack: new Map(),
      byAlbum: new Map(),
      byArtist: new Map(),
    };

    if (full) {
      // 100 is MusicBrainz's own max per request. Worth asking for here
      // specifically because this is a deliberate, one-off search (see the
      // full-gating comment above) and because MusicBrainz's search has no
      // popularity ranking -- a generic title ties many entries at the same
      // score, so a well-known match can easily sit outside the first 20
      // for no reason related to actual relevance. Deezer's popularity
      // index (fetched alongside, see applyPopularityBoost) is what
      // actually rescues a well-known match from that tie, rather than
      // just hoping it's in the wider pool.
      const FULL_SEARCH_LIMIT = 100;
      const deezer = new DeezerAPI();
      [artists, releaseGroups, recordings, popularity] = await Promise.all([
        musicbrainz.searchArtists(query),
        musicbrainz.searchReleaseGroups(query, FULL_SEARCH_LIMIT),
        musicbrainz.searchRecordings(query, FULL_SEARCH_LIMIT),
        deezer.buildPopularityIndex(query),
      ]);
    } else {
      artists = await musicbrainz.searchArtists(query);
    }

    // Capped the same way searchArtists' own 20-result page was -- bounds
    // how many Fanart.tv lookups fan out below, and keeps the row to a
    // sensible length -- after merging gives the three result sets a
    // chance to actually compete on relevance first, rather than just
    // taking the top 20 of each before anything is comparable.
    const merged = mergeMusicSearchResults(artists, releaseGroups, recordings);
    const candidates = applyPopularityBoost(merged, popularity).slice(0, 20);

    const fanarttv = new FanartTvAPI();
    const images: { thumbUrl?: string; backgroundUrl?: string }[] =
      fanarttv.hasApiKey
        ? await Promise.all(
            candidates.map((candidate) =>
              lookupArtistImages(fanarttv, candidate.artistId)
            )
          )
        : candidates.map(() => ({}));

    return res.status(200).json({
      results: candidates.map((candidate, i) => ({
        mbid: candidate.artistId,
        name: candidate.artistName,
        type: candidate.artist?.type,
        disambiguation: candidate.artist?.disambiguation,
        country: candidate.artist?.country,
        imageUrl: images[i].thumbUrl,
        beginYear: candidate.artist?.['life-span']?.begin?.slice(0, 4),
        // Why this artist matched, for the UI to show as context (e.g.
        // "Album: Homecoming") when it wasn't their own name that matched.
        matchType: candidate.matchType,
        matchTitle: candidate.matchTitle,
      })),
    });
  } catch (e) {
    logger.error('Failed to search MusicBrainz', {
      label: 'Music',
      message: e.message,
    });
    next({ status: 500, message: 'Failed to search for artists' });
  }
});

musicRoutes.get<{ mbid: string }>('/artist/:mbid', async (req, res, next) => {
  try {
    const musicbrainz = new MusicBrainzAPI();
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
          message: e.message,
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
      message: e.message,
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

    const { mbid } = req.body as { mbid: string };

    try {
      const lookup = await lidarr.api.lookupArtistByMbid(mbid);

      if (!lookup) {
        return next({
          status: 404,
          message: "Lidarr's metadata provider has no match for this artist",
        });
      }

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
    } catch (e) {
      logger.error('Failed to request artist via Lidarr', {
        label: 'Music',
        message: e.message,
      });
      next({ status: 500, message: 'Failed to add artist to Lidarr' });
    }
  }
);

export default musicRoutes;
