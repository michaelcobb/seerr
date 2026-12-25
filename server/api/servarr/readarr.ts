import ServarrBase from './base';

/**
 * Readarr API client.
 *
 * Readarr's v1 API is the same Servarr-family shape Lidarr's v1 exposes
 * (system/status, qualityProfile, rootfolder, tag, command -- all already
 * provided by ServarrBase), just with "author"/"book" in place of
 * "artist"/"album". This class adds the author/book endpoints that back the
 * audiobook/ebook request flow, mirroring lidarr.ts's artist/album methods
 * field-for-field.
 *
 * One real difference from the Lidarr integration: Lidarr's own metadata
 * provider and Seerr's music search (MusicBrainz) share the same id space
 * (a MusicBrainz artist id), so an artist can be looked up by exact id via
 * `lidarr:<mbid>`. Readarr's metadata provider (Goodreads, via the
 * rresurrected fork's bundled bookinfo service) and Seerr's book search
 * (Open Library, see server/api/openlibrary.ts) do NOT share an id space --
 * there is no "Goodreads id" exposed by Open Library's free API to look up
 * by. So books.ts resolves by searching Readarr's own lookup endpoints by
 * author name / book title text instead of by a shared foreign id, and the
 * methods below take a plain search term rather than a `readarr:<id>`
 * exact-match term.
 */

export interface ReadarrMetadataProfile {
  id: number;
  name: string;
}

export interface ReadarrAuthorLookupResult {
  authorName: string;
  foreignAuthorId: string; // Goodreads author id, as a string
  overview?: string;
  genres?: string[];
  images?: { coverType: string; url: string }[];
  // present only once the author already exists in Readarr's own DB
  id?: number;
  monitored?: boolean;
}

export interface ReadarrAuthor extends ReadarrAuthorLookupResult {
  id: number;
  monitored: boolean;
  path?: string;
  qualityProfileId: number;
  metadataProfileId: number;
  // What Readarr does with books it discovers for this author later on.
  monitorNewItems?: 'all' | 'none' | 'new';
}

export interface ReadarrBook {
  id: number;
  // Goodreads work id -- not matched against anything from Open Library
  // (see the class-level comment above); books.ts finds the right one by
  // title instead.
  foreignBookId: string;
  title: string;
  authorId: number;
  monitored: boolean;
  // Goodreads-sourced series name (e.g. "Mistborn", "The Stormlight
  // Archive"), present only when this book is part of one. books.ts uses
  // this to expand a single-book request into "the whole series", since a
  // reader asking for one volume of a series almost always wants the rest
  // of it too. Absent entirely for standalone books.
  seriesTitle?: string;
  statistics?: { bookFileCount: number };
}

/**
 * Readarr's /author/lookup proxies Goodreads' own fuzzy name search, which
 * ranks results by Goodreads' own relevance scoring -- not by how closely
 * the candidate's name actually matches what was searched for. For an
 * uncommon name, especially one with a middle name/initial Open Library
 * supplies but Goodreads doesn't expect, the top-ranked "hit" can be a
 * completely unrelated author (e.g. searching "Viktor Emil Frankl" surfaces
 * "Andrew Tengan" ahead of the real "Viktor E. Frankl" entry). Blindly
 * trusting index 0, as this used to, silently attaches the request to the
 * wrong person instead of failing. These helpers re-rank the candidates by
 * actual name similarity to the search term before anything is trusted.
 */
function normalizeAuthorNameForMatch(name: string): string[] {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length > 1); // drop initials/punctuation remnants
}

// "Brian Herbert" and "Frank Herbert" share a surname but are different
// people, so the first names must agree too -- either the same name, or an
// initial standing in for it ("J.K." / "Joanne").
function firstNamesCompatible(a: string, b: string): boolean {
  const first = (name: string) =>
    name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)[0] ?? '';
  const [x, y] = [first(a), first(b)];

  return x === y || ((x.length === 1 || y.length === 1) && x[0] === y[0]);
}

function scoreAuthorNameMatch(
  requestedName: string,
  candidateName: string
): number {
  const requestedTokens = normalizeAuthorNameForMatch(requestedName);
  const candidateTokens = normalizeAuthorNameForMatch(candidateName);

  if (requestedTokens.length === 0 || candidateTokens.length === 0) {
    return 0;
  }

  const candidateTokenSet = new Set(candidateTokens);
  const sharedTokenCount = requestedTokens.filter((token) =>
    candidateTokenSet.has(token)
  ).length;

  // The surname is the strongest, least-ambiguous signal -- a shared first
  // name alone (e.g. "Andrew") proves nothing. Require it before giving any
  // credit for overall token overlap.
  const surnameMatches =
    requestedTokens[requestedTokens.length - 1] ===
    candidateTokens[candidateTokens.length - 1];

  if (!surnameMatches || !firstNamesCompatible(requestedName, candidateName)) {
    return 0;
  }

  return sharedTokenCount / requestedTokens.length;
}

/**
 * Picks the lookup candidate whose name actually matches the search term,
 * instead of just trusting Goodreads' own relevance ranking. Returns
 * undefined (treated upstream as "no match") rather than guessing, if no
 * candidate's surname matches at all -- a clean miss is safer than silently
 * attaching a request to the wrong author.
 */
export function pickBestAuthorMatch<T extends { authorName: string }>(
  requestedName: string,
  candidates: T[]
): T | undefined {
  let best: T | undefined;
  let bestScore = 0;

  for (const candidate of candidates) {
    const score = scoreAuthorNameMatch(requestedName, candidate.authorName);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return best;
}

class ReadarrAPI extends ServarrBase<Record<string, never>> {
  constructor({ url, apiKey }: { url: string; apiKey: string }) {
    super({ url, apiKey, cacheName: 'readarr', apiName: 'Readarr' });
  }

  public getMetadataProfiles = async (): Promise<ReadarrMetadataProfile[]> => {
    try {
      const data = await this.getRolling<ReadarrMetadataProfile[]>(
        '/metadataprofile',
        undefined,
        3600
      );

      return data;
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to retrieve metadata profiles: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getAuthors = async (): Promise<ReadarrAuthor[]> => {
    try {
      // Not cached with a TTL, same reasoning as Lidarr's getArtists: a
      // stale "not yet added" answer would let a request silently no-op.
      const response = await this.axios.get<ReadarrAuthor[]>('/author');

      return response.data;
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to retrieve authors: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getAuthor = async (authorId: number): Promise<ReadarrAuthor> => {
    try {
      const response = await this.axios.get<ReadarrAuthor>(
        `/author/${authorId}`
      );

      return response.data;
    } catch (e) {
      throw new Error(`[Readarr] Failed to retrieve author: ${e.message}`, {
        cause: e,
      });
    }
  };

  public setAuthorMonitored = async (
    author: ReadarrAuthor,
    monitored: boolean,
    monitorNewItems = author.monitorNewItems
  ): Promise<ReadarrAuthor> => {
    try {
      const response = await this.axios.put<ReadarrAuthor>(
        `/author/${author.id}`,
        { ...author, monitored, monitorNewItems }
      );

      return response.data;
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to update author monitored status: ${e.message}`,
        { cause: e }
      );
    }
  };

  /**
   * Looks up an author by plain name text via Readarr's own metadata-
   * provider lookup, then picks the candidate whose name best matches what
   * was actually searched for -- see pickBestAuthorMatch above. Returns
   * undefined if nothing came back, or if no candidate's surname matches the
   * search term at all. Unlike Lidarr's lookupArtistByMbid, this can't ask
   * for an exact id match -- see the class-level comment -- so books.ts
   * should treat this as "best guess by name" and not assume it is always
   * the right author when a name is ambiguous/common.
   */
  public lookupAuthorByName = async (
    name: string
  ): Promise<ReadarrAuthorLookupResult | undefined> => {
    try {
      const response = await this.axios.get<ReadarrAuthorLookupResult[]>(
        '/author/lookup',
        { params: { term: name } }
      );

      return pickBestAuthorMatch(name, response.data);
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to look up author "${name}": ${e.message}`,
        { cause: e }
      );
    }
  };

  public addAuthor = async (options: {
    author: ReadarrAuthorLookupResult;
    qualityProfileId: number;
    metadataProfileId: number;
    rootFolderPath: string;
    tags?: number[];
    // Same deferred-search convention as Lidarr's addArtist: a whole-author
    // "Request All Books" request monitors/searches everything; a single-
    // book request adds the author unmonitored with no blanket search, then
    // monitors/searches only the one matching book afterwards.
    monitor?: 'all' | 'none';
    searchForMissingBooks?: boolean;
  }): Promise<ReadarrAuthor> => {
    try {
      const response = await this.axios.post<ReadarrAuthor>('/author', {
        ...options.author,
        qualityProfileId: options.qualityProfileId,
        metadataProfileId: options.metadataProfileId,
        rootFolderPath: options.rootFolderPath,
        tags: options.tags ?? [],
        monitored: true,
        // Readarr defaults this to 'all', which monitors (and downloads) the
        // rest of the author's catalog as it is discovered, even when the
        // add itself asked for no books.
        monitorNewItems: options.monitor ?? 'all',
        addOptions: {
          monitor: options.monitor ?? 'all',
          searchForMissingBooks: options.searchForMissingBooks ?? true,
        },
      });

      return response.data;
    } catch (e) {
      throw new Error(`[Readarr] Failed to add author: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * All of an author's books as Readarr knows them (populated from its own
   * metadata provider once the author has been added, even if unmonitored)
   * -- used to find the Readarr-internal book id matching a requested title.
   */
  public getBooks = async (authorId: number): Promise<ReadarrBook[]> => {
    try {
      const response = await this.axios.get<ReadarrBook[]>('/book', {
        params: { authorId },
      });

      return response.data;
    } catch (e) {
      throw new Error(`[Readarr] Failed to retrieve books: ${e.message}`, {
        cause: e,
      });
    }
  };

  /** Ids of the books that are downloading or waiting to be imported. */
  public getQueuedBookIds = async (): Promise<Set<number>> => {
    try {
      const response = await this.axios.get<{
        records: { bookId?: number }[];
      }>('/queue', { params: { pageSize: 1000 } });

      return new Set(
        response.data.records.flatMap((r) => (r.bookId ? [r.bookId] : []))
      );
    } catch (e) {
      throw new Error(`[Readarr] Failed to retrieve queue: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * Flips monitored on/off for specific books, same bulk shape Readarr's
   * own UI uses -- the book-level analogue of Lidarr's monitorAlbums.
   */
  public monitorBooks = async (
    bookIds: number[],
    monitored = true
  ): Promise<void> => {
    try {
      await this.axios.put('/book/monitor', { bookIds, monitored });
    } catch (e) {
      throw new Error(`[Readarr] Failed to monitor books: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * Triggers Readarr to immediately search for specific books, the
   * book-level analogue of Lidarr's searchAlbums.
   */
  public searchBooks = async (bookIds: number[]): Promise<void> => {
    try {
      await this.runCommand('BookSearch', { bookIds });
    } catch (e) {
      throw new Error(`[Readarr] Failed to search books: ${e.message}`, {
        cause: e,
      });
    }
  };
}

export default ReadarrAPI;
