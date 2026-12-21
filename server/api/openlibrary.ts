import cacheManager from '@server/lib/cache';
import ExternalAPI from '@server/api/externalapi';

// Open Library's API is free and keyless, but -- like MusicBrainz -- it asks
// anonymous clients to identify themselves with a descriptive User-Agent
// rather than hammering it anonymously. See
// https://openlibrary.org/developers/api
const OPENLIBRARY_USER_AGENT =
  'Seerr-Readarr-Patch/1.0 ( https://github.com/michaelcobb/seerr )';

export interface OpenLibraryAuthorSearchResult {
  key: string; // "OL123A"
  name: string;
  birth_date?: string;
  top_work?: string;
  work_count?: number;
}

interface OpenLibraryAuthorSearchResponse {
  docs: OpenLibraryAuthorSearchResult[];
}

export interface OpenLibraryAuthorDetail {
  key: string; // "/authors/OL123A"
  name: string;
  bio?: string | { type: string; value: string };
  birth_date?: string;
  death_date?: string;
  photos?: number[];
}

export interface OpenLibraryWork {
  key: string; // "/works/OL456W"
  title: string;
  first_publish_date?: string;
  covers?: number[];
}

interface OpenLibraryAuthorWorksResponse {
  entries: OpenLibraryWork[];
}

// One row of Open Library's general /search.json (works, not authors) --
// used to find a book by TITLE rather than by its author's name, so a query
// like "The Phoenix Project" surfaces Gene Kim the same way "Gene Kim"
// itself would. author_name/author_key are parallel arrays (co-authored
// works list more than one); searchWorks below lets a caller take just the
// primary (first) one, the same convention music.ts's
// primaryCreditedArtist uses for a multi-artist MusicBrainz credit.
export interface OpenLibrarySearchDoc {
  key: string; // "/works/OL456W"
  title: string;
  author_name?: string[];
  author_key?: string[]; // bare ids ("OL123A"), same as searchAuthors' key
  first_publish_year?: number;
  cover_i?: number;
}

interface OpenLibrarySearchResponse {
  docs: OpenLibrarySearchDoc[];
}

function bioText(bio: OpenLibraryAuthorDetail['bio']): string | undefined {
  if (!bio) return undefined;
  return typeof bio === 'string' ? bio : bio.value;
}

// Open Library ids come back as either a bare id ("OL123A") from search or
// a path ("/authors/OL123A") from the author/works endpoints -- callers
// pass whichever one a route is holding, and this always returns the bare
// id, which is what every endpoint below (and the covers CDN) actually
// wants on the URL.
function bareOlid(id: string): string {
  return id.replace(/^\/(authors|works)\//, '');
}

class OpenLibraryAPI extends ExternalAPI {
  constructor() {
    super(
      'https://openlibrary.org',
      {},
      {
        headers: {
          'User-Agent': OPENLIBRARY_USER_AGENT,
        },
        nodeCache: cacheManager.getCache('openlibrary').data,
        rateLimit: {
          maxRequests: 3,
          maxRPS: 3,
        },
      }
    );
  }

  // Capped at 20 to match the page size the rest of Seerr's search results
  // use (TMDB, MusicBrainz) -- Open Library already ranks by its own
  // relevance/work-count signal.
  public searchAuthors = async (
    query: string
  ): Promise<OpenLibraryAuthorSearchResult[]> => {
    if (!query.trim()) {
      return [];
    }

    try {
      const data = await this.get<OpenLibraryAuthorSearchResponse>(
        '/search/authors.json',
        { params: { q: query, limit: 20 } },
        21600
      );

      return data.docs;
    } catch (e) {
      throw new Error(
        `[Open Library] Failed to search authors: ${e.message}`,
        { cause: e }
      );
    }
  };

  // Capped at 20 for the same reason searchAuthors is -- matches the page
  // size the rest of Seerr's search results use, and Open Library already
  // ranks its own search.json results by relevance.
  public searchWorks = async (
    query: string
  ): Promise<OpenLibrarySearchDoc[]> => {
    if (!query.trim()) {
      return [];
    }

    try {
      const data = await this.get<OpenLibrarySearchResponse>(
        '/search.json',
        {
          params: {
            q: query,
            fields: 'key,title,author_name,author_key,first_publish_year,cover_i',
            limit: 20,
          },
        },
        21600
      );

      return data.docs;
    } catch (e) {
      throw new Error(`[Open Library] Failed to search works: ${e.message}`, {
        cause: e,
      });
    }
  };

  public getAuthor = async (olid: string): Promise<OpenLibraryAuthorDetail> => {
    try {
      const data = await this.get<OpenLibraryAuthorDetail>(
        `/authors/${bareOlid(olid)}.json`,
        undefined,
        21600
      );

      return data;
    } catch (e) {
      throw new Error(
        `[Open Library] Failed to retrieve author ${olid}: ${e.message}`,
        { cause: e }
      );
    }
  };

  // Sorted newest-first by the route, same as the music artist page's
  // release-groups -- Open Library's own ordering is inconsistent (it
  // reflects edition-add order, not publication date).
  public getAuthorWorks = async (olid: string): Promise<OpenLibraryWork[]> => {
    try {
      const data = await this.get<OpenLibraryAuthorWorksResponse>(
        `/authors/${bareOlid(olid)}/works.json`,
        { params: { limit: 200 } },
        21600
      );

      return data.entries;
    } catch (e) {
      throw new Error(
        `[Open Library] Failed to retrieve works for author ${olid}: ${e.message}`,
        { cause: e }
      );
    }
  };
}

export function openLibraryAuthorPhotoUrl(olid: string): string {
  return `https://covers.openlibrary.org/a/olid/${bareOlid(olid)}-M.jpg`;
}

export function openLibraryCoverUrl(coverId: number): string {
  return `https://covers.openlibrary.org/b/id/${coverId}-M.jpg`;
}

export { bioText };

export default OpenLibraryAPI;
