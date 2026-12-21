import type { OpenLibraryWork } from '@server/api/openlibrary';
import OpenLibraryAPI, {
  bioText,
  openLibraryAuthorPhotoUrl,
  openLibraryCoverUrl,
} from '@server/api/openlibrary';
import type { ReadarrBook } from '@server/api/servarr/readarr';
import ReadarrAPI from '@server/api/servarr/readarr';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { isAuthenticated } from '@server/middleware/auth';
import { Router } from 'express';

/**
 * Book/audiobook search/discover/request.
 *
 * Same "direct add" relationship as music.ts has with Lidarr: search Open
 * Library for an author, show their works, then ask the default Readarr
 * server to add+monitor the matching author/book, which makes Readarr go
 * search for and grab it. No Seerr-side request/approval record -- status
 * is always read live from Readarr.
 *
 * Unlike music.ts, there's no shared id space to match a search result
 * straight onto a Readarr record (MusicBrainz ids ARE Lidarr's own ids;
 * Open Library ids are NOT Readarr's -- Readarr's metadata comes from
 * Goodreads, see readarr.ts's class-level comment). So /request below
 * resolves by looking the author/book up in Readarr by name/title text,
 * the same way someone typing into Readarr's own "Add Author" search would.
 */

const booksRoutes = Router();

const openlibrary = new OpenLibraryAPI();

function getDefaultReadarr() {
  const settings = getSettings();
  const readarrSettings =
    settings.readarr.find((r) => r.isDefault && !r.is4k) ??
    settings.readarr[0];

  if (!readarrSettings) {
    return undefined;
  }

  return {
    settings: readarrSettings,
    api: new ReadarrAPI({
      apiKey: readarrSettings.apiKey,
      url: ReadarrAPI.buildUrl(readarrSettings, '/api/v1'),
    }),
  };
}

// Normalizes a title/name for a loose equality check -- strips
// punctuation/case/whitespace differences that would otherwise make
// "The Fellowship of the Ring" and "the fellowship of the ring:" compare
// unequal even though they're clearly the same book. Readarr's book titles
// (from Goodreads) and Open Library's work titles are independently
// curated, so an exact string match is too strict.
function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function findMatchingBook(
  books: ReadarrBook[],
  title: string
): ReadarrBook | undefined {
  const target = normalizeTitle(title);
  return (
    books.find((b) => normalizeTitle(b.title) === target) ??
    // Fall back to a "starts with" match -- a subtitle Goodreads kept and
    // Open Library trimmed (or vice versa) is common enough that an exact
    // match alone would miss real matches.
    books.find(
      (b) =>
        normalizeTitle(b.title).startsWith(target) ||
        target.startsWith(normalizeTitle(b.title))
    )
  );
}

// Readarr's seriesTitle field (sourced from Goodreads) is often a COMPOUND
// string listing several series at once, each with its own position number,
// e.g. "The Stormlight Archive #4; The Cosmere Universe #15" -- a specific
// series plus "The Cosmere Universe", the umbrella meta-series spanning
// nearly everything this author has written. Two books later in the same
// specific series carry different position numbers even for the identical
// series name ("...Saga #1..." vs "...Saga #2..."), so comparing the raw
// compound string would never group them together; comparing on every
// component (including the umbrella one) would instead massively
// over-match, grouping unrelated series that merely share a universe. So
// only the first (most specific) listed series is used, with its position
// number stripped.
function primarySeriesName(seriesTitle: string): string {
  const [first] = seriesTitle.split(';');
  return (first ?? '').replace(/#[\d.]+\s*$/, '').trim();
}

// All of an author's book ids that share the same primary series name,
// loosely matched for the same reason findMatchingBook is: Goodreads'
// series naming can vary in punctuation/case across entries in the same
// series. Used to expand a single-book request into "the whole series".
function seriesBookIds(books: ReadarrBook[], seriesTitle: string): number[] {
  const target = normalizeTitle(primarySeriesName(seriesTitle));
  if (!target) {
    return [];
  }
  return books
    .filter(
      (b) =>
        b.seriesTitle &&
        normalizeTitle(primarySeriesName(b.seriesTitle)) === target
    )
    .map((b) => b.id);
}

booksRoutes.get('/search', async (req, res, next) => {
  const query = (req.query.query as string | undefined) ?? '';

  try {
    const authors = await openlibrary.searchAuthors(query);

    return res.status(200).json({
      results: authors.map((author) => ({
        olid: author.key,
        name: author.name,
        birthDate: author.birth_date,
        topWork: author.top_work,
        workCount: author.work_count,
        imageUrl: openLibraryAuthorPhotoUrl(author.key),
      })),
    });
  } catch (e) {
    logger.error('Failed to search Open Library', {
      label: 'Books',
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to search for authors' });
  }
});

booksRoutes.get<{ olid: string }>('/author/:olid', async (req, res, next) => {
  try {
    const [author, works] = await Promise.all([
      openlibrary.getAuthor(req.params.olid),
      openlibrary.getAuthorWorks(req.params.olid),
    ]);

    // Per-book monitored state, same reasoning as music.ts's
    // monitoredAlbumIds: an author can already exist in Readarr with only
    // one book monitored (a book-level request), so "alreadyAdded" on the
    // author alone isn't enough to disable every book's own entry. Matching
    // is by title text (see findMatchingBook), not by id -- there is no
    // shared id to key a Set by the way monitoredAlbumIds keys off
    // foreignAlbumId, so this instead checks each work against the live
    // Readarr book list directly.
    let alreadyAdded = false;
    let readarrBooks: ReadarrBook[] = [];
    const readarr = getDefaultReadarr();
    if (readarr) {
      try {
        const existing = await readarr.api.getAuthors();
        const existingAuthor = existing.find(
          (a) => a.authorName.toLowerCase() === author.name.toLowerCase()
        );
        alreadyAdded = !!existingAuthor;

        if (existingAuthor) {
          readarrBooks = await readarr.api.getBooks(existingAuthor.id);
        }
      } catch (e) {
        // Don't fail the whole author page just because the live Readarr
        // status check failed -- same tolerance music.ts's artist page has.
        logger.warn('Failed to check Readarr for an existing author', {
          label: 'Books',
          errorMessage: e.message,
        });
      }
    }

    const sortedWorks = [...works].sort((a, b) =>
      (b.first_publish_date ?? '').localeCompare(a.first_publish_date ?? '')
    );

    return res.status(200).json({
      olid: author.key,
      name: author.name,
      bio: bioText(author.bio),
      birthYear: author.birth_date,
      imageUrl: author.photos?.length
        ? openLibraryAuthorPhotoUrl(author.key)
        : undefined,
      works: sortedWorks.map((work: OpenLibraryWork) => {
        const match = readarrBooks.length
          ? findMatchingBook(readarrBooks, work.title)
          : undefined;
        return {
          id: work.key,
          title: work.title,
          firstPublishDate: work.first_publish_date,
          coverUrl: work.covers?.[0]
            ? openLibraryCoverUrl(work.covers[0])
            : undefined,
          alreadyAdded: !!match?.monitored,
          // Only known once this book is already in Readarr's own DB (i.e.
          // the author has been added before) -- undefined otherwise, since
          // Open Library doesn't expose series groupings itself. The
          // frontend uses this to label the button "Request Series" and to
          // mark siblings as requested together; /request below resolves
          // this independently at request time regardless, so a book not
          // yet in Readarr still expands to its series correctly once it is.
          // Shown as just the primary series name (see primarySeriesName)
          // -- Readarr's raw field is a compound "Series #N; Other #M" string
          // that isn't meant for display.
          seriesTitle: match?.seriesTitle
            ? primarySeriesName(match.seriesTitle)
            : undefined,
        };
      }),
      canRequest: !!readarr,
      alreadyAdded,
    });
  } catch (e) {
    logger.error('Failed to retrieve Open Library author', {
      label: 'Books',
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to retrieve author' });
  }
});

booksRoutes.post(
  '/request',
  isAuthenticated(Permission.REQUEST),
  async (req, res, next) => {
    const readarr = getDefaultReadarr();

    if (!readarr) {
      return next({
        status: 412,
        message: 'No Readarr server is configured',
      });
    }

    // title (an Open Library work title), when present, requests just that
    // one book instead of the author's whole bibliography -- the
    // book-level request granularity, mirroring music.ts's albumId. Omitted:
    // request everything by this author.
    const { authorName, title } = req.body as {
      authorName: string;
      title?: string;
    };

    try {
      const lookup = await readarr.api.lookupAuthorByName(authorName);

      if (!lookup) {
        return next({
          status: 404,
          message: "Readarr's metadata provider has no match for this author",
        });
      }

      if (!title) {
        if (lookup.id) {
          // Already exists in Readarr -- but possibly only because an
          // earlier book-level request added it with monitor: 'none' and
          // just that one book monitored. Same expand-what's-unmonitored
          // logic as music.ts's whole-artist branch.
          const authorId = lookup.id;
          const readarrAuthor = await readarr.api.getAuthor(authorId);
          const books = await readarr.api.getBooks(authorId);
          const unmonitoredBookIds = books
            .filter((b) => !b.monitored)
            .map((b) => b.id);

          if (readarrAuthor.monitored && !unmonitoredBookIds.length) {
            return res.status(200).json({ alreadyAdded: true });
          }

          if (!readarrAuthor.monitored) {
            await readarr.api.setAuthorMonitored(readarrAuthor, true);
          }
          if (unmonitoredBookIds.length) {
            await readarr.api.monitorBooks(unmonitoredBookIds, true);
            await readarr.api.searchBooks(unmonitoredBookIds);
          }

          logger.info(
            `Expanded author "${lookup.authorName}" to monitor its remaining books via Readarr`,
            { label: 'Books', userId: req.user?.id }
          );

          return res.status(201).json({ alreadyAdded: false });
        }

        const metadataProfiles = await readarr.api.getMetadataProfiles();

        const added = await readarr.api.addAuthor({
          author: lookup,
          qualityProfileId: readarr.settings.activeProfileId,
          metadataProfileId: metadataProfiles[0]?.id ?? 1,
          rootFolderPath: readarr.settings.activeDirectory,
          tags: readarr.settings.tags,
        });

        logger.info(`Requested author "${added.authorName}" via Readarr`, {
          label: 'Books',
          userId: req.user?.id,
        });

        return res.status(201).json({ alreadyAdded: false });
      }

      // Book-level request: get the author into Readarr's own database
      // without monitoring or grabbing anything yet if it isn't there
      // already -- same reasoning as music.ts's album-level branch.
      let authorId = lookup.id;
      const isNewAuthor = !authorId;
      if (!authorId) {
        const metadataProfiles = await readarr.api.getMetadataProfiles();

        const added = await readarr.api.addAuthor({
          author: lookup,
          qualityProfileId: readarr.settings.activeProfileId,
          metadataProfileId: metadataProfiles[0]?.id ?? 1,
          rootFolderPath: readarr.settings.activeDirectory,
          tags: readarr.settings.tags,
          monitor: 'none',
          searchForMissingBooks: false,
        });
        authorId = added.id;
      }

      // Same async-population retry Lidarr's album list needed -- a
      // freshly-added author's book list is populated by Readarr's own
      // metadata refresh, not synchronously within POST /author.
      const BOOK_LIST_RETRY_DELAYS_MS = [0, 1000, 2000, 3000, 5000];
      let books: ReadarrBook[] = [];
      for (const delayMs of BOOK_LIST_RETRY_DELAYS_MS) {
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        books = await readarr.api.getBooks(authorId);
        if (books.length) break;
      }

      const existingBook = findMatchingBook(books, title);

      if (!existingBook) {
        return next({
          status: 404,
          message: "Readarr's metadata provider has no match for this book",
        });
      }

      // A reader requesting one volume of a series almost always wants the
      // rest of it too -- so when Readarr's own metadata says this book
      // belongs to a series, request every book in that series instead of
      // just the one that was clicked. Standalone books (no seriesTitle)
      // keep the original single-book behavior. Guard against a seriesTitle
      // that only matched this one record (a data quirk, or a genuine
      // series of one) by falling back to the single book either way.
      const matchedSeriesIds = existingBook.seriesTitle
        ? seriesBookIds(books, existingBook.seriesTitle)
        : [];
      const targetBookIds = matchedSeriesIds.length
        ? matchedSeriesIds
        : [existingBook.id];

      if (isNewAuthor) {
        const readarrAuthor = await readarr.api.getAuthor(authorId);
        if (!readarrAuthor.monitored) {
          await readarr.api.setAuthorMonitored(readarrAuthor, true);
        }
        const targetIdSet = new Set(targetBookIds);
        const otherBookIds = books
          .filter((b) => !targetIdSet.has(b.id))
          .map((b) => b.id);
        if (otherBookIds.length) {
          await readarr.api.monitorBooks(otherBookIds, false);
        }

        await readarr.api.monitorBooks(targetBookIds, true);
        await readarr.api.searchBooks(targetBookIds);
      } else {
        // Existing author: only monitor/search whichever of the target
        // books aren't already monitored (a previous request may have
        // already grabbed part of this series).
        const alreadyMonitoredIds = new Set(
          books.filter((b) => b.monitored).map((b) => b.id)
        );
        const idsToMonitor = targetBookIds.filter(
          (id) => !alreadyMonitoredIds.has(id)
        );

        if (!idsToMonitor.length) {
          return res.status(200).json({ alreadyAdded: true });
        }

        await readarr.api.monitorBooks(idsToMonitor, true);
        await readarr.api.searchBooks(idsToMonitor);
      }

      const seriesNote = matchedSeriesIds.length
        ? ` (entire "${primarySeriesName(existingBook.seriesTitle ?? '')}" series, ${targetBookIds.length} book${
            targetBookIds.length === 1 ? '' : 's'
          })`
        : '';
      logger.info(
        `Requested book "${existingBook.title}" by "${lookup.authorName}" via Readarr${seriesNote}`,
        { label: 'Books', userId: req.user?.id }
      );

      return res.status(201).json({ alreadyAdded: false });
    } catch (e) {
      logger.error('Failed to request author/book via Readarr', {
        label: 'Books',
        errorMessage: e.message,
      });
      next({ status: 500, message: 'Failed to add author/book to Readarr' });
    }
  }
);

export default booksRoutes;
