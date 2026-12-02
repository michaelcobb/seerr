import ExternalAPI from '@server/api/externalapi';

// Deezer's public search API (no API key, no auth) is used as a second,
// popularity-ranked source of song matches for music.ts's /search route.
// MusicBrainz's own search has no concept of fame -- a generic title like
// "Homecoming" ties thousands of recordings at the same text-relevance
// score, so a well-known track can be entirely absent from even
// MusicBrainz's own max page size for no reason related to relevance.
// Deezer's `rank` field (roughly stream/listen based, not text-relevance)
// finds the right song immediately; music.ts resolves each matching
// artist to a MusicBrainz id afterwards, since Deezer's own ids aren't
// MusicBrainz's and Lidarr can only request by a MusicBrainz id.
// https://developers.deezer.com/api/search

export interface DeezerArtist {
  id: number;
  name: string;
  // Direct, keyless HTTPS CDN photo URLs Deezer already returns on every
  // track search -- a free, zero-extra-call image source for a song match,
  // used as a fallback when Fanart.tv has nothing (or as the only art for
  // a "pending" match that hasn't been resolved to a MusicBrainz id yet).
  picture_medium?: string;
  picture_big?: string;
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
}

export { normalize as normalizeForDeezerLookup };
export default DeezerAPI;
