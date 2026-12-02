import cacheManager from '@server/lib/cache';
import ExternalAPI from '@server/api/externalapi';

// MusicBrainz asks anonymous (no API key) clients to stay at ~1 request per
// second and to send a descriptive User-Agent with a contact URL. See
// https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting
const MUSICBRAINZ_USER_AGENT =
  'Seerr-Lidarr-Patch/1.0 ( https://github.com/michaelcobb/seerr )';

export interface MusicBrainzArtist {
  id: string; // MusicBrainz ID (mbid)
  name: string;
  disambiguation?: string;
  type?: string; // Person | Group | Orchestra | Choir | Character | Other
  country?: string;
  score?: number;
  'life-span'?: { begin?: string; end?: string; ended?: boolean };
  // Only present when the request asked for inc=ratings -- a community
  // rating (0-5), not TMDB-style and far sparser: most artists have none.
  rating?: { value?: number; 'votes-count'?: number };
}

interface MusicBrainzArtistSearchResponse {
  created: string;
  count: number;
  offset: number;
  artists: MusicBrainzArtist[];
}

export interface MusicBrainzReleaseGroup {
  id: string;
  title: string;
  'primary-type'?: string;
  'first-release-date'?: string;
  'secondary-types'?: string[];
}

interface MusicBrainzArtistDetail extends MusicBrainzArtist {
  'release-groups'?: MusicBrainzReleaseGroup[];
}

export interface MusicBrainzArtistAlias {
  name: string;
  'sort-name'?: string;
  locale?: string | null;
  type?: string | null;
  // MusicBrainz's own "most representative" alternate name for a locale --
  // e.g. "Kanye West" for the artist MusicBrainz lists today as "Ye".
  primary?: boolean | null;
  begin?: string | null;
  end?: string | null;
  ended?: boolean;
}

interface MusicBrainzArtistAliasesResponse {
  aliases?: MusicBrainzArtistAlias[];
}

// Shared by release-group and recording search results: who performed it,
// in credited order (a feature/collab has more than one entry). Search
// routes use the first entry as "the" artist to link a match back to --
// same convention MusicBrainz's own web search results list uses.
export interface MusicBrainzArtistCredit {
  name: string;
  joinphrase?: string;
  artist: {
    id: string;
    name: string;
    'sort-name'?: string;
    disambiguation?: string;
  };
}

export interface MusicBrainzReleaseGroupSearchResult {
  id: string;
  title: string;
  score?: number;
  'primary-type'?: string;
  'first-release-date'?: string;
  'artist-credit'?: MusicBrainzArtistCredit[];
}

interface MusicBrainzReleaseGroupSearchResponse {
  'release-groups': MusicBrainzReleaseGroupSearchResult[];
}

export interface MusicBrainzRecordingSearchResult {
  id: string;
  title: string;
  score?: number;
  'artist-credit'?: MusicBrainzArtistCredit[];
}

interface MusicBrainzRecordingSearchResponse {
  recordings: MusicBrainzRecordingSearchResult[];
}

class MusicBrainzAPI extends ExternalAPI {
  constructor() {
    super(
      'https://musicbrainz.org/ws/2',
      { fmt: 'json' },
      {
        headers: {
          'User-Agent': MUSICBRAINZ_USER_AGENT,
        },
        nodeCache: cacheManager.getCache('musicbrainz').data,
        rateLimit: {
          maxRequests: 1,
          maxRPS: 1,
        },
      }
    );
  }

  // Capped at 20 (MusicBrainz's own default would be ~25) to match the page
  // size Seerr's TMDB movie/show search uses, and -- more importantly -- to
  // bound how many Fanart.tv image lookups music.ts's /search route fans out
  // to afterwards (one per returned artist, itself rate-limited to 5/sec).
  // MusicBrainz already returns artist search results ranked by its own
  // relevance score, so this keeps the top N most relevant, not an arbitrary
  // slice.
  public searchArtists = async (query: string): Promise<MusicBrainzArtist[]> => {
    if (!query.trim()) {
      return [];
    }

    try {
      const data = await this.get<MusicBrainzArtistSearchResponse>(
        '/artist',
        { params: { query, limit: 20 } },
        21600
      );

      return data.artists;
    } catch (e) {
      throw new Error(
        `[MusicBrainz] Failed to search artists: ${e.message}`,
        { cause: e }
      );
    }
  };

  // Same capping rationale as searchArtists above. music.ts's unified
  // /search merges this with searchArtists/searchRecordings and dedupes
  // down to one card per artist, so a generous per-entity-type limit here
  // just gives that merge more candidates to rank from -- it doesn't mean
  // 20 release-group cards can show up on their own.
  //
  // `limit` defaults to 20 for the plain path, but the /search route's
  // `full` (deliberate, one-off) search asks for MusicBrainz's max of 100.
  // MusicBrainz's search has no popularity signal -- a generic one-word
  // title like "Homecoming" ties dozens/hundreds of release-groups and
  // recordings at the same relevance score, and which ones land in the
  // first 20 is arbitrary. 100 (the API's own ceiling) gives a well-known
  // but not top-of-alphabet match a real chance of being included, without
  // the unbounded growth a true "search everything" would mean for the
  // merge step and the Fanart.tv fan-out below it (both still work off the
  // final top-20-by-score slice, so this only widens the candidate pool
  // that gets ranked from, not what finally renders).
  public searchReleaseGroups = async (
    query: string,
    limit = 20
  ): Promise<MusicBrainzReleaseGroupSearchResult[]> => {
    if (!query.trim()) {
      return [];
    }

    try {
      const data = await this.get<MusicBrainzReleaseGroupSearchResponse>(
        '/release-group',
        { params: { query, limit } },
        21600
      );

      return data['release-groups'];
    } catch (e) {
      throw new Error(
        `[MusicBrainz] Failed to search release groups: ${e.message}`,
        { cause: e }
      );
    }
  };

  public searchRecordings = async (
    query: string,
    limit = 20
  ): Promise<MusicBrainzRecordingSearchResult[]> => {
    if (!query.trim()) {
      return [];
    }

    try {
      const data = await this.get<MusicBrainzRecordingSearchResponse>(
        '/recording',
        { params: { query, limit } },
        21600
      );

      return data.recordings;
    } catch (e) {
      throw new Error(
        `[MusicBrainz] Failed to search recordings: ${e.message}`,
        { cause: e }
      );
    }
  };

  // Just the alias names for one artist (e.g. "Kanye West" for the artist
  // MusicBrainz lists today as "Ye") -- Lidarr's own artist record has no
  // equivalent field at all; it stores exactly one name, and its indexer
  // search is built from that name alone. Used to give Lidarr's search a
  // second try under a name an indexer might actually recognize when the
  // canonical one draws a blank, for a renamed artist or anyone in a
  // similar situation. Primary aliases (MusicBrainz's own "most
  // representative" alternate name for a locale) are sorted first, since a
  // historical/locale-specific variant is far less likely to be what an
  // indexer's release names actually use.
  public getArtistAliases = async (mbid: string): Promise<string[]> => {
    try {
      const data = await this.get<MusicBrainzArtistAliasesResponse>(
        `/artist/${mbid}`,
        { params: { inc: 'aliases' } },
        21600
      );

      const sorted = [...(data.aliases ?? [])].sort(
        (a, b) => Number(b.primary ?? false) - Number(a.primary ?? false)
      );

      const seen = new Set<string>();
      const names: string[] = [];
      for (const alias of sorted) {
        const key = alias.name?.trim().toLowerCase();
        if (key && !seen.has(key)) {
          seen.add(key);
          names.push(alias.name);
        }
      }

      return names;
    } catch (e) {
      throw new Error(
        `[MusicBrainz] Failed to retrieve artist aliases ${mbid}: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getArtist = async (mbid: string): Promise<MusicBrainzArtistDetail> => {
    try {
      const data = await this.get<MusicBrainzArtistDetail>(
        `/artist/${mbid}`,
        { params: { inc: 'release-groups ratings' } },
        21600
      );

      return data;
    } catch (e) {
      throw new Error(
        `[MusicBrainz] Failed to retrieve artist ${mbid}: ${e.message}`,
        { cause: e }
      );
    }
  };
}

export default MusicBrainzAPI;
