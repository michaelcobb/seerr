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
  // Only present once Readarr has actually looked -- lets a caller tell
  // "monitored, still waiting on a grab" apart from "monitored and already
  // on disk" without a second request. bookFileCount is the one that
  // matters; the rest ride along for free in the same payload.
  statistics?: {
    bookFileCount: number;
    bookCount: number;
    totalBookCount: number;
    sizeOnDisk: number;
    percentOfBooks: number;
  };
}

export interface ReadarrQualityProfileItem {
  allowed: boolean;
  // A leaf item names its own format directly; Readarr also supports
  // grouping several formats under one named, nested item (rare in
  // practice for the Spoken/ebook split this feature cares about, but
  // handled below rather than assumed away).
  quality?: { id: number; name: string };
  name?: string;
  items?: ReadarrQualityProfileItem[];
}

export interface ReadarrQualityProfile {
  id: number;
  name: string;
  items: ReadarrQualityProfileItem[];
}

export interface ReadarrRelease {
  guid: string;
  indexerId: number;
  title: string;
  quality: { quality: { id: number; name: string } };
  rejected: boolean;
  // Why Readarr's own decision engine turned this down, in its own words
  // (e.g. "Unable to parse books from release name", "Unknown Author",
  // "Not an upgrade for existing book file") -- empty when accepted.
  rejections: string[];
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
    monitored: boolean
  ): Promise<ReadarrAuthor> => {
    try {
      const response = await this.axios.put<ReadarrAuthor>(
        `/author/${author.id}`,
        { ...author, monitored }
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
   * provider lookup. Returns the single best (first) match, or undefined if
   * nothing came back. Unlike Lidarr's lookupArtistByMbid, this can't ask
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

      return response.data[0];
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

  public getQualityProfile = async (
    id: number
  ): Promise<ReadarrQualityProfile> => {
    try {
      const response = await this.axios.get<ReadarrQualityProfile>(
        `/qualityprofile/${id}`
      );

      return response.data;
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to retrieve quality profile ${id}: ${e.message}`,
        { cause: e }
      );
    }
  };

  /**
   * Every release Readarr's configured indexers currently have for a book --
   * the same live interactive-search results its own "Interactive Search"
   * button shows, rejected ones (and WHY they were rejected) included. Each
   * call triggers a fresh indexer search, same cost as the UI action, so
   * callers should use this sparingly (missing/monitored books only, not on
   * every book in the library).
   */
  public getReleases = async (bookId: number): Promise<ReadarrRelease[]> => {
    try {
      const response = await this.axios.get<ReadarrRelease[]>('/release', {
        params: { bookId },
      });

      return response.data;
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to retrieve releases for book ${bookId}: ${e.message}`,
        { cause: e }
      );
    }
  };

  /**
   * Forces Readarr to grab a specific release regardless of why its own
   * decision engine rejected it -- the exact same call its UI's manual
   * "download" button on a rejected release makes (POST /release with the
   * release's own guid+indexerId, looked up from the 30-minute cache the
   * preceding getReleases call populated). Readarr does NOT re-check quality
   * or rejection rules on this call, so a caller MUST have already decided
   * independently that this release is both the right book and an allowed
   * format before calling this.
   */
  public grabRelease = async (
    release: { guid: string; indexerId: number },
    bookId: number
  ): Promise<void> => {
    try {
      await this.axios.post('/release', {
        guid: release.guid,
        indexerId: release.indexerId,
        bookId,
      });
    } catch (e) {
      throw new Error(
        `[Readarr] Failed to grab release "${release.guid}": ${e.message}`,
        { cause: e }
      );
    }
  };
}

export default ReadarrAPI;
