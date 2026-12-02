import ExternalAPI from '@server/api/externalapi';

// Deezer's public search API (no API key, no auth) is used purely as a
// popularity signal for music.ts's /search route. MusicBrainz's own search
// has no concept of fame -- a generic title like "Homecoming" ties dozens
// of recordings at the same text-relevance score, so a well-known track can
// land anywhere in that tie, including outside the slice that finally gets
// shown. Deezer's `rank` field (roughly stream/listen based, not
// text-relevance) lets music.ts break those ties toward the track people
// actually mean.
//
// Deliberately read-only and best-effort everywhere: a Deezer miss, a
// network error, or Deezer being unreachable should never fail or even
// affect a music search -- it only ever adds a boost when it clearly
// confirms a match. See findPopularity below and its lookupPopularity
// caller in music.ts.
// https://developers.deezer.com/api/search

export interface DeezerArtist {
  id: number;
  name: string;
}

export interface DeezerAlbum {
  id: number;
  title: string;
}

export interface DeezerTrack {
  id: number;
  title: string;
  rank: number;
  artist: DeezerArtist;
  album: DeezerAlbum;
}

interface DeezerTrackSearchResponse {
  data: DeezerTrack[];
  total: number;
}

// Lowercases and strips punctuation/whitespace differences so "Kanye West"
// and "kanye-west" (or a trailing "feat. ..." Deezer sometimes keeps on the
// artist name) compare equal to MusicBrainz's own spelling often enough to
// be useful. Not meant to be a fuzzy matcher -- just tolerant of the small
// formatting differences between two independent databases.
function normalize(value: string | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip accents
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

class DeezerAPI extends ExternalAPI {
  constructor() {
    super(
      'https://api.deezer.com',
      {},
      {
        // Deezer doesn't publish an official limit; kept modest since this
        // only ever runs once per deliberate full search, same spirit as
        // Fanart.tv's image lookups elsewhere in this file set.
        rateLimit: {
          maxRequests: 5,
          maxRPS: 5,
        },
      }
    );
  }

  // Not cached (no ttl passed) -- a popularity signal is read once per
  // search call and merged in-memory by the caller; nothing here is kept
  // across requests the way MusicBrainz/Fanart.tv responses are.
  public searchTracks = async (
    query: string,
    limit = 25
  ): Promise<DeezerTrack[]> => {
    if (!query.trim()) {
      return [];
    }

    try {
      const data = await this.get<DeezerTrackSearchResponse>('/search', {
        params: { q: query, limit },
      });

      return data.data ?? [];
    } catch (e) {
      throw new Error(`[Deezer] Failed to search tracks: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * A best-effort popularity index built from one Deezer track search, for
   * music.ts to use as a tie-breaker when ranking MusicBrainz candidates
   * it otherwise can't distinguish by fame. Three lookup kinds, matching
   * music.ts's three MusicBrainz match types:
   *  - by `artist|track title` (for a song/recording match)
   *  - by `artist|album title` (for an album/release-group match -- taken
   *    from the album a matching track belongs to, since Deezer's track
   *    search is the only one of its endpoints confirmed to carry `rank`)
   *  - by `artist` alone (for an artist-name match -- the artist's single
   *    most popular matching track stands in for the artist's own fame)
   * Each is independent and additive: a candidate is looked up by whichever
   * kind applies to it, never combined.
   */
  public buildPopularityIndex = async (
    query: string
  ): Promise<{
    byTrack: Map<string, number>;
    byAlbum: Map<string, number>;
    byArtist: Map<string, number>;
  }> => {
    const byTrack = new Map<string, number>();
    const byAlbum = new Map<string, number>();
    const byArtist = new Map<string, number>();

    let tracks: DeezerTrack[] = [];
    try {
      tracks = await this.searchTracks(query);
    } catch (e) {
      // Popularity is a nice-to-have, never a reason to fail the search.
      return { byTrack, byAlbum, byArtist };
    }

    for (const track of tracks) {
      const artistKey = normalize(track.artist?.name);
      if (!artistKey) continue;

      const trackKey = `${artistKey}|${normalize(track.title)}`;
      if (!byTrack.has(trackKey) || byTrack.get(trackKey)! < track.rank) {
        byTrack.set(trackKey, track.rank);
      }

      if (track.album?.title) {
        const albumKey = `${artistKey}|${normalize(track.album.title)}`;
        if (!byAlbum.has(albumKey) || byAlbum.get(albumKey)! < track.rank) {
          byAlbum.set(albumKey, track.rank);
        }
      }

      if (!byArtist.has(artistKey) || byArtist.get(artistKey)! < track.rank) {
        byArtist.set(artistKey, track.rank);
      }
    }

    return { byTrack, byAlbum, byArtist };
  };
}

export { normalize as normalizeForDeezerLookup };
export default DeezerAPI;
