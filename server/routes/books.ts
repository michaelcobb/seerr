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
import { appDataPath } from '@server/utils/appDataVolume';
import { Router } from 'express';
import fs from 'fs';
import path from 'path';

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

export function getDefaultReadarr() {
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
export function normalizeTitle(title: string): string {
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

// Readarr's own post-add pipeline for a brand-new author (refresh metadata,
// populate the full book list, fetch cover art) finishes well after POST
// /author itself returns and well after the book list first appears (what
// the retry loop below waits for) -- live-observed testing this feature
// against a large, prolific author's catalog (238 Open Library works):
// monitoring just the requested series right after the book list first
// showed up got silently overridden later once Readarr's own slower
// pipeline finished discovering the rest of the author's catalog, which
// left a pile of unrelated series monitored -- apparently Readarr's own
// default for books it discovers after the initial add call, regardless of
// the monitor: 'none' addOption used at add time. This is the exact race
// music.ts documents and works around for Lidarr; mirrored here with a
// fire-and-forget re-assert a couple more times on a delay, rather than
// blocking the response the person is waiting on.
// Where readarr-autopilot's periodic reassert stage reads back "what
// should stay monitored" -- see the "Readarr autopilot" section of the
// Arr-stack autopilot setup guide. Readarr's own built-in "Refresh Author"
// scheduled task re-derives monitoring from its metadata provider once a
// day for EVERY author (confirmed live via its /api/v1/system/task list --
// this isn't limited to a manual "Refresh & Scan" click), which silently
// undoes whatever this route set. Seerr's own 20s/60s re-asserts
// (scheduleSeriesMonitoringReassert) only cover the few minutes right after
// a request; this file is the durable record that lets something running
// continuously (the autopilot container, not Seerr itself) notice and
// correct the drift for as long as the server keeps running, not just
// right after a request.
//
// Shape: { "<authorId>": [bookId, bookId, ...] }. A given author's array
// only ever grows (set union) as more series/books from that author get
// requested -- this file never removes an id, so manually unmonitoring
// something in Readarr's own UI will get silently re-monitored by the
// autopilot on its next cycle. That's a deliberate tradeoff for now (see
// the guide) -- there's no "stop tracking this one" mechanism yet.
const READARR_MONITORING_STATE_FILENAME = 'readarr-monitoring.json';

export function readarrMonitoringStatePath(): string {
  return path.join(appDataPath(), READARR_MONITORING_STATE_FILENAME);
}

// The read side of the same file persistDesiredMonitoring writes --
// { "<authorId>": [bookId, ...] } for every author/book Seerr has ever
// requested via Readarr. readarrForceGrab (the force-grab job) uses this as
// its scope: only books THIS app asked for are eligible for the "match
// confidently enough to override Readarr's own rejection" treatment below,
// never the library at large.
export function readDesiredMonitoring(): Record<string, number[]> {
  try {
    return JSON.parse(fs.readFileSync(readarrMonitoringStatePath(), 'utf8'));
  } catch {
    return {};
  }
}

function persistDesiredMonitoring(authorId: number, bookIds: number[]): void {
  const statePath = readarrMonitoringStatePath();
  let state: Record<string, number[]> = {};
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    // File doesn't exist yet, or is corrupt -- start fresh either way. Not
    // logged as an error: a missing file on first-ever request is normal.
    state = {};
  }

  const key = String(authorId);
  const existing = new Set(state[key] ?? []);
  bookIds.forEach((id) => existing.add(id));
  state[key] = Array.from(existing).sort((a, b) => a - b);

  try {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch (e) {
    logger.warn('Book request: failed to persist desired-monitoring state', {
      label: 'Books',
      statePath,
      errorMessage: e.message,
    });
  }
}

async function applySeriesOnlyMonitoring(
  readarr: { api: ReadarrAPI },
  authorId: number,
  targetTitle: string,
  { unmonitorOthers }: { unmonitorOthers: boolean }
): Promise<
  { book: ReadarrBook; seriesSize: number; newlyMonitoredCount: number } | undefined
> {
  const readarrAuthor = await readarr.api.getAuthor(authorId);
  if (!readarrAuthor.monitored) {
    await readarr.api.setAuthorMonitored(readarrAuthor, true);
  }

  const books = await readarr.api.getBooks(authorId);
  const existingBook = findMatchingBook(books, targetTitle);
  if (!existingBook) {
    return undefined;
  }

  const matchedSeriesIds = existingBook.seriesTitle
    ? seriesBookIds(books, existingBook.seriesTitle)
    : [];
  const targetBookIds = matchedSeriesIds.length
    ? matchedSeriesIds
    : [existingBook.id];

  // Record these as "should stay monitored" regardless of whether anything
  // changes below -- this also covers the case where everything was
  // already correctly monitored, so a drift-check later still has the full
  // set to compare against.
  persistDesiredMonitoring(authorId, targetBookIds);

  if (unmonitorOthers) {
    const targetIdSet = new Set(targetBookIds);
    const otherBookIds = books
      .filter((b) => !targetIdSet.has(b.id))
      .map((b) => b.id);
    if (otherBookIds.length) {
      await readarr.api.monitorBooks(otherBookIds, false);
    }
  }

  // Only (re-)monitor and search whichever target books aren't already
  // monitored -- for an existing author this avoids re-triggering a Readarr
  // search for series-mates an earlier request already grabbed. For a new
  // author, or a delayed re-assert (unmonitorOthers always true there),
  // every target book is still unmonitored at this point anyway, so this
  // ends up being all of them.
  const alreadyMonitoredIds = new Set(
    books.filter((b) => b.monitored).map((b) => b.id)
  );
  const idsToMonitor = targetBookIds.filter(
    (id) => !alreadyMonitoredIds.has(id)
  );

  if (idsToMonitor.length) {
    await readarr.api.monitorBooks(idsToMonitor, true);
    await readarr.api.searchBooks(idsToMonitor);
  }

  // existingBook was fetched before the monitorBooks call above set it
  // monitored -- returning it as-is would report its stale pre-call
  // monitored value to callers (scheduleSeriesMonitoringReassert logs
  // exactly this to confirm the fix stuck), which would make a real
  // failure and a successful re-assert look identical in the logs.
  return {
    book: { ...existingBook, monitored: true },
    seriesSize: targetBookIds.length,
    newlyMonitoredCount: idsToMonitor.length,
  };
}

function scheduleSeriesMonitoringReassert(
  readarr: { api: ReadarrAPI },
  authorId: number,
  targetTitle: string,
  delayMs: number
) {
  setTimeout(() => {
    applySeriesOnlyMonitoring(readarr, authorId, targetTitle, {
      unmonitorOthers: true,
    })
      .then((result) => {
        logger.info('Book request: delayed re-assert of monitoring', {
          label: 'Books',
          authorId,
          targetTitle,
          delayMs,
          found: !!result,
          monitored: result?.book.monitored,
          seriesSize: result?.seriesSize,
        });
      })
      .catch((e) => {
        logger.warn('Book request: delayed re-assert failed', {
          label: 'Books',
          authorId,
          targetTitle,
          delayMs,
          errorMessage: e.message,
        });
      });
  }, delayMs).unref();
}

// One candidate author to show a card for, with the reason it matched the
// query -- its own name, or a book title (mirrors music.ts's
// MusicSearchCandidate/matchType, minus the pending-resolve machinery: an
// Open Library work-search hit already carries a usable author name + id
// directly, with no separate resolve step needed).
interface BookSearchCandidate {
  olid: string;
  name: string;
  birthDate?: string;
  topWork?: string;
  workCount?: number;
  matchType: 'author' | 'book';
  matchTitle?: string;
  // The matched book's own cover (from Open Library's work-search doc),
  // when there is one -- lets the UI show the book's cover instead of the
  // author's headshot for a card that matched by title, same reasoning as
  // music.ts's fallbackImageUrl for a song match's Deezer artist photo.
  matchCoverId?: number;
}

booksRoutes.get('/search', async (req, res, next) => {
  const query = (req.query.query as string | undefined) ?? '';

  try {
    // Open Library's author-name search alone misses a query that's a book
    // TITLE rather than an author's name -- "The Phoenix Project" doesn't
    // match "Gene Kim" as a name, even though it's his best-known book.
    // search.json (searchWorks) covers that: it searches titles directly
    // and gives back each work's primary author. Each source is isolated
    // with its own catch, same reasoning as music.ts's artist/album/song
    // fan-out -- a transient failure in one must not wipe out matches that
    // already succeeded from the other.
    const [authors, workDocs] = await Promise.all([
      openlibrary.searchAuthors(query).catch((e) => {
        logger.warn(
          'Author-name matching unavailable for this search (Open Library failure) -- continuing with book-title matches only',
          { label: 'Books', errorMessage: e.message }
        );
        return [];
      }),
      openlibrary.searchWorks(query).catch((e) => {
        logger.warn(
          'Book-title matching unavailable for this search (Open Library failure) -- continuing with author-name matches only',
          { label: 'Books', errorMessage: e.message }
        );
        return [];
      }),
    ]);

    const candidatesByAuthor = new Map<string, BookSearchCandidate>();

    // Direct author-name matches go in first, so a book-title match for the
    // same author (added below) never displaces the richer author-name
    // result (topWork/workCount/birthDate) for that same olid.
    authors.forEach((author) => {
      candidatesByAuthor.set(author.key, {
        olid: author.key,
        name: author.name,
        birthDate: author.birth_date,
        topWork: author.top_work,
        workCount: author.work_count,
        matchType: 'author',
      });
    });

    // Book-title matches fill in authors the name search didn't surface.
    // Only the primary (first) credited author is used -- same convention
    // music.ts's primaryCreditedArtist uses for a multi-artist credit.
    workDocs.forEach((doc) => {
      const olid = doc.author_key?.[0];
      const name = doc.author_name?.[0];
      if (!olid || !name || candidatesByAuthor.has(olid)) {
        return;
      }
      candidatesByAuthor.set(olid, {
        olid,
        name,
        matchType: 'book',
        matchTitle: doc.title,
        matchCoverId: doc.cover_i,
      });
    });

    // Both sources already come back ranked by Open Library's own
    // relevance, and Map iteration preserves insertion order -- so this is
    // already author matches (in their own order) followed by book matches
    // (in theirs), capped the same way searchAuthors' own page was.
    const top = Array.from(candidatesByAuthor.values()).slice(0, 20);

    return res.status(200).json({
      results: top.map((candidate) => ({
        olid: candidate.olid,
        name: candidate.name,
        birthDate: candidate.birthDate,
        topWork: candidate.topWork,
        workCount: candidate.workCount,
        imageUrl: openLibraryAuthorPhotoUrl(candidate.olid),
        // Why this author matched, for the UI to show as context (e.g.
        // "Book: The Phoenix Project") when it wasn't their own name that
        // matched -- mirrors music.ts's matchType/matchTitle.
        matchType: candidate.matchType,
        matchTitle: candidate.matchTitle,
        // The matched book's own cover, when Open Library has one -- lets
        // the UI show that instead of the author's headshot for a card
        // that matched by title (see BookSearchCandidate.matchCoverId).
        matchCoverUrl: candidate.matchCoverId
          ? openLibraryCoverUrl(candidate.matchCoverId)
          : undefined,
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

      if (!findMatchingBook(books, title)) {
        return next({
          status: 404,
          message: "Readarr's metadata provider has no match for this book",
        });
      }

      // A reader requesting one volume of a series almost always wants the
      // rest of it too -- so when Readarr's own metadata says this book
      // belongs to a series, request every book in that series instead of
      // just the one that was clicked (see applySeriesOnlyMonitoring and
      // seriesBookIds above). Only a brand-new author gets its other,
      // unrelated books explicitly unmonitored -- an existing author may
      // have other books a previous request already grabbed on purpose.
      const result = await applySeriesOnlyMonitoring(readarr, authorId, title, {
        unmonitorOthers: isNewAuthor,
      });

      if (!result) {
        return next({
          status: 404,
          message: "Readarr's metadata provider has no match for this book",
        });
      }

      if (!isNewAuthor && !result.newlyMonitoredCount) {
        // Every target book (the clicked one, and the rest of its series)
        // was already monitored -- nothing new to do.
        return res.status(200).json({ alreadyAdded: true });
      }

      if (isNewAuthor) {
        // The first, synchronous pass above can still lose a race against
        // Readarr's own slower post-add pipeline -- see
        // applySeriesOnlyMonitoring's comment. Re-apply it a couple more
        // times on a delay, well after the response the person is waiting
        // on.
        scheduleSeriesMonitoringReassert(readarr, authorId, title, 20_000);
        scheduleSeriesMonitoringReassert(readarr, authorId, title, 60_000);
      }

      const seriesNote =
        result.seriesSize > 1
          ? ` (entire "${primarySeriesName(
              result.book.seriesTitle ?? ''
            )}" series, ${result.seriesSize} books)`
          : '';
      logger.info(
        `Requested book "${result.book.title}" by "${lookup.authorName}" via Readarr${seriesNote}`,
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
