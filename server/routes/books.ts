import type { OpenLibraryWork } from '@server/api/openlibrary';
import OpenLibraryAPI, {
  bioText,
  openLibraryAuthorPhotoUrl,
  openLibraryCoverUrl,
} from '@server/api/openlibrary';
import type { ReadarrAuthor, ReadarrAuthorLookupResult, ReadarrBook } from '@server/api/servarr/readarr';
import ReadarrAPI, { pickBestAuthorMatch } from '@server/api/servarr/readarr';
import { Permission } from '@server/lib/permissions';
import type { ReadarrSettings } from '@server/lib/settings';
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
 * Library for an author, show their works, then ask every configured Readarr
 * server to add+monitor the matching author/book, which makes Readarr go
 * search for and grab it. Readarr allows one format per author, so getting
 * both the audiobook and the ebook takes one server for each; the server's
 * name in Settings is what the UI labels its status with. No Seerr-side request/approval record -- status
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

// Open Library's author search returns plenty of real authors who simply
// have no photo on file -- most don't. Rather than 404ing, its covers CDN
// returns a 200 with a tiny (43-byte) transparent placeholder GIF, which
// slips past the existing "is this a well-formed image URL" safety check
// and renders in the UI as a blank, broken-looking card. A HEAD request's
// content-length tells the two apart cheaply, without downloading the
// image. An author's photo essentially never changes once set (or unset),
// so results are cached for the life of the process -- a restart is the
// only way this goes stale, which is fine for something this static.
const authorPhotoCache = new Map<string, Promise<boolean>>();
const REAL_PHOTO_MIN_BYTES = 100; // Open Library's placeholder is 43 bytes

async function hasRealAuthorPhoto(olid: string): Promise<boolean> {
  const cached = authorPhotoCache.get(olid);
  if (cached) {
    return cached;
  }

  const check = (async () => {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2500);
      try {
        const response = await fetch(openLibraryAuthorPhotoUrl(olid), {
          method: 'HEAD',
          signal: controller.signal,
        });
        const length = Number(response.headers.get('content-length') ?? '0');
        return response.ok && length > REAL_PHOTO_MIN_BYTES;
      } finally {
        clearTimeout(timeout);
      }
    } catch (e) {
      // Network hiccup or timeout -- fail open rather than hiding an author
      // match just because one HEAD request was slow or dropped.
      logger.debug('Author photo check failed, assuming photo exists', {
        label: 'Books',
        olid,
        errorMessage: e.message,
      });
      return true;
    }
  })();

  authorPhotoCache.set(olid, check);
  return check;
}

interface BookServer {
  settings: ReadarrSettings;
  api: ReadarrAPI;
}

// Every server a request goes to, default first.
function getBookServers(): BookServer[] {
  return getSettings()
    .readarr.filter((r) => !r.is4k)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((settings) => ({
      settings,
      api: new ReadarrAPI({
        apiKey: settings.apiKey,
        url: ReadarrAPI.buildUrl(settings, '/api/v1'),
      }),
    }));
}

// Normalizes a title/name for a loose equality check -- strips
// punctuation/case/whitespace differences that would otherwise make
// "The Fellowship of the Ring" and "the fellowship of the ring:" compare
// unequal even though they're clearly the same book. Readarr's book titles
// (from Goodreads) and Open Library's work titles are independently
// curated, so an exact string match is too strict.
function normalizeTitle(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// The title with its subtitle, bracketed note, etc. cut off, once for each
// place it could be cut: "Emma: A Novel (Annotated)" gives "emma" and
// "emma a novel".
function titlesWithoutSubtitle(title: string): string[] {
  return Array.from(title.matchAll(/[:;,([/]|\s[-\u2013\u2014]\s/g), (m) =>
    normalizeTitle(title.slice(0, m.index))
  ).filter(Boolean);
}

export function findMatchingBook(
  books: ReadarrBook[],
  title: string
): ReadarrBook | undefined {
  const target = normalizeTitle(title);
  if (!target) {
    return undefined;
  }

  // Goodreads and Open Library often disagree on whether to include the
  // subtitle, so fall back to comparing without it. Only a real subtitle
  // counts: "Dune" must not match "Dune Messiah", nor "Harry Potter" every
  // book in the series. The shortest candidate is the one with least extra.
  const targetWithoutSubtitle = titlesWithoutSubtitle(title);
  return (
    books.find((b) => normalizeTitle(b.title) === target) ??
    books
      .filter(
        (b) =>
          titlesWithoutSubtitle(b.title).includes(target) ||
          targetWithoutSubtitle.includes(normalizeTitle(b.title))
      )
      .sort((a, b) => a.title.length - b.title.length)[0]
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
// (scheduleMonitoringReassert) only cover the few minutes right after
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
//
// Author/book ids are only unique within one Readarr server, so each server
// has its own file. The first server (id 0) keeps the original name, which is
// the one readarr-autopilot is configured to read.
function readarrMonitoringStatePath(serverId: number): string {
  return path.join(
    appDataPath(),
    serverId === 0
      ? 'readarr-monitoring.json'
      : `readarr-monitoring-${serverId}.json`
  );
}

function readDesiredMonitoring(serverId: number): Record<string, number[]> {
  try {
    return JSON.parse(
      fs.readFileSync(readarrMonitoringStatePath(serverId), 'utf8')
    );
  } catch {
    // File doesn't exist yet, or is corrupt -- start fresh either way. Not
    // logged as an error: a missing file on first-ever request is normal.
    return {};
  }
}

function persistDesiredMonitoring(
  serverId: number,
  authorId: number,
  bookIds: number[]
): void {
  const statePath = readarrMonitoringStatePath(serverId);
  const state = readDesiredMonitoring(serverId);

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

// What a book-level request asks for: just the one book, or its whole series.
interface BookTarget {
  title: string;
  wholeSeries: boolean;
}

async function applyMonitoring(
  readarr: BookServer,
  authorId: number,
  target: BookTarget,
  { unmonitorOthers }: { unmonitorOthers: boolean }
): Promise<
  { book: ReadarrBook; seriesSize: number; newlyMonitoredCount: number } | undefined
> {
  const readarrAuthor = await readarr.api.getAuthor(authorId);
  if (!readarrAuthor.monitored) {
    await readarr.api.setAuthorMonitored(readarrAuthor, true);
  }

  const books = await readarr.api.getBooks(authorId);
  const existingBook = findMatchingBook(books, target.title);
  if (!existingBook) {
    return undefined;
  }

  const matchedSeriesIds =
    target.wholeSeries && existingBook.seriesTitle
      ? seriesBookIds(books, existingBook.seriesTitle)
      : [];
  const targetBookIds = matchedSeriesIds.length
    ? matchedSeriesIds
    : [existingBook.id];

  // Record these as "should stay monitored" regardless of whether anything
  // changes below -- this also covers the case where everything was
  // already correctly monitored, so a drift-check later still has the full
  // set to compare against.
  persistDesiredMonitoring(readarr.settings.id, authorId, targetBookIds);

  if (unmonitorOthers) {
    // Includes this author's earlier requests: two books requested close
    // together must not cancel each other out.
    const requestedIds = new Set(
      readDesiredMonitoring(readarr.settings.id)[String(authorId)]
    );
    const otherBookIds = books
      .filter((b) => !requestedIds.has(b.id))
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
  // monitored value to callers (scheduleMonitoringReassert logs
  // exactly this to confirm the fix stuck), which would make a real
  // failure and a successful re-assert look identical in the logs.
  return {
    book: { ...existingBook, monitored: true },
    seriesSize: targetBookIds.length,
    newlyMonitoredCount: idsToMonitor.length,
  };
}

// Applies to an author some other request or Readarr's own disk scan added a
// moment ago just as much as to one added here: the first refresh finishes by
// applying the "monitor nothing" the author was added with, which drops the
// requested book too. It can take minutes for a prolific author, hence the
// spread. Later refreshes leave monitoring alone. Does nothing (and searches
// nothing) when the books are still monitored.
const MONITORING_REASSERT_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000];

function scheduleMonitoringReassert(
  readarr: BookServer,
  authorId: number,
  target: BookTarget
) {
  for (const delayMs of MONITORING_REASSERT_DELAYS_MS) {
    setTimeout(() => {
      applyMonitoring(readarr, authorId, target, {
        unmonitorOthers: false,
      })
        .then((result) => {
          if (!result || result.newlyMonitoredCount) {
            logger.info('Book request: restored monitoring', {
              label: 'Books',
              server: readarr.settings.name,
              authorId,
              title: target.title,
              found: !!result,
              restored: result?.newlyMonitoredCount,
            });
          }
        })
        .catch((e) => {
          logger.warn('Book request: monitoring check failed', {
            label: 'Books',
            server: readarr.settings.name,
            authorId,
            title: target.title,
            errorMessage: e.message,
          });
        });
    }, delayMs).unref();
  }
}

// Frankl incident follow-up (2026-12-23): even the extended ~29s
// synchronous retry (see the comment above BOOK_LIST_RETRY_DELAYS_MS) isn't
// enough for a very prolific author (~90 Goodreads works) -- the Jellyfin
// Enhanced plugin's own HttpClient.Timeout (45s) aborts the request
// client-side before Readarr's discovery pipeline ever surfaces the
// specific book, and the server then 404s into the void after the client
// has already given up, reporting a false failure even though the author
// was safely added with nothing monitored yet. This keeps checking, well
// past any client-side timeout, until Readarr's metadata provider finally
// surfaces the specific requested book, then applies the normal
// single-book-only targeting once it does. Used only for a brand-new
// author whose synchronous retry window came up empty -- an existing
// author's catalog is already fully populated, so a miss there is a real
// mismatch, not a population race.
const BACKGROUND_BOOK_MATCH_POLL_DELAYS_MS = [
  15_000, 15_000, 30_000, 30_000, 60_000, 60_000, 60_000, 60_000, 60_000,
]; // ~6 minutes, on top of the ~29s synchronous window already spent

function scheduleBackgroundBookMatch(
  readarr: BookServer,
  authorId: number,
  target: BookTarget,
  userId: number | undefined
) {
  (async () => {
    for (const delayMs of BACKGROUND_BOOK_MATCH_POLL_DELAYS_MS) {
      await new Promise((r) => setTimeout(r, delayMs));
      const books = await readarr.api.getBooks(authorId);
      if (!findMatchingBook(books, target.title)) {
        continue;
      }
      const result = await applyMonitoring(readarr, authorId, target, {
        unmonitorOthers: true,
      });
      if (result) {
        logger.info(
          `Book request (${readarr.settings.name}): background match succeeded for "${target.title}" (author ${authorId})`,
          { label: 'Books', userId, monitored: result.book.monitored }
        );
        scheduleMonitoringReassert(readarr, authorId, target);
        return;
      }
    }
    logger.warn(
      `Book request (${readarr.settings.name}): background match gave up for "${target.title}" (author ${authorId}) -- Readarr's metadata provider never surfaced a matching book`,
      { label: 'Books', userId }
    );
  })().catch((e) => {
    logger.warn('Book request: background match failed', {
      label: 'Books',
      authorId,
      title: target.title,
      errorMessage: e.message,
    });
  });
}

// Readarr's metadata lookups can outlast this API client's timeout the first
// time an author is seen, then answer quickly once Readarr has them cached.
// These only run in the background, so waiting and asking again is free, and
// giving up would silently drop the request.
const LOOKUP_ATTEMPTS = 4;
const LOOKUP_RETRY_DELAY_MS = 15_000;

async function lookupAuthorWithRetry(
  readarr: BookServer,
  authorName: string
): Promise<ReadarrAuthorLookupResult | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await readarr.api.lookupAuthorByName(authorName);
    } catch (e) {
      if (attempt >= LOOKUP_ATTEMPTS) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, LOOKUP_RETRY_DELAY_MS));
    }
  }
}

// A failed add may still have worked: Readarr carries on after the client
// times out, and another request may have added the same author first.
async function addOrFindAuthor(
  readarr: BookServer,
  options: Parameters<ReadarrAPI['addAuthor']>[0]
): Promise<ReadarrAuthor> {
  try {
    return await readarr.api.addAuthor(options);
  } catch (e) {
    for (let attempt = 1; attempt <= LOOKUP_ATTEMPTS; attempt++) {
      const authors = await readarr.api.getAuthors().catch(() => []);
      const added = authors.find(
        (a) => a.foreignAuthorId === options.author.foreignAuthorId
      );
      if (added) {
        return added;
      }
      await new Promise((r) => setTimeout(r, LOOKUP_RETRY_DELAY_MS));
    }
    throw e;
  }
}

// Frankl incident, final form (2026-12-23): addAuthor() itself can take
// 30-40+ seconds for a prolific author (Readarr's own synchronous-ish
// Goodreads lookup during add) -- on its own this already eats most of the
// Jellyfin Enhanced plugin's 45s client timeout, before any book-matching
// retry even starts. Blocking the response on ANY part of this pipeline
// for a brand-new author is fundamentally unreliable, so the whole
// add -> wait-for-book -> target pipeline runs fully in the background,
// delegating the actual matching/polling to scheduleBackgroundBookMatch
// once the author exists.
function scheduleBackgroundAuthorAddAndMatch(
  readarr: BookServer,
  lookup: ReadarrAuthorLookupResult,
  target: BookTarget,
  userId: number | undefined
) {
  (async () => {
    const metadataProfiles = await readarr.api.getMetadataProfiles();
    const added = await addOrFindAuthor(readarr, {
      author: lookup,
      qualityProfileId: readarr.settings.activeProfileId,
      metadataProfileId: metadataProfiles[0]?.id ?? 1,
      rootFolderPath: readarr.settings.activeDirectory,
      tags: readarr.settings.tags,
      monitor: 'none',
      searchForMissingBooks: false,
    });
    logger.info(
      `Book request (${readarr.settings.name}): background author add succeeded for "${lookup.authorName}" (author ${added.id}) -- now waiting for "${target.title}" to appear`,
      { label: 'Books', userId }
    );
    scheduleBackgroundBookMatch(readarr, added.id, target, userId);
  })().catch((e) => {
    logger.warn('Book request: background author add failed', {
      label: 'Books',
      authorName: lookup.authorName,
      title: target.title,
      errorMessage: e.message,
    });
  });
}

function scheduleBackgroundAuthorLookupAddAndMatch(
  readarr: BookServer,
  authorName: string,
  target: BookTarget | undefined,
  userId: number | undefined
) {
  (async () => {
    // Frankl incident, part 2 (2026-12-23): the lookup call itself --
    // Readarr's own Goodreads-backed /author/lookup proxy -- was observed
    // taking up to Readarr's own 60s axios timeout for a prolific author
    // ("Viktor Emil Frankl"), independent of and prior to the addAuthor()
    // latency patched above. Callers only reach this function once a fast
    // local getAuthors() check has already come back empty, so this is the
    // genuinely-unknown-locally path; it must still never block the HTTP
    // response the caller already sent.
    const lookup = await lookupAuthorWithRetry(readarr, authorName);

    if (!lookup) {
      logger.warn(
        `Book request (${readarr.settings.name}): background author lookup found no Readarr metadata-provider match for "${authorName}"`,
        { label: 'Books', userId, title: target?.title }
      );
      return;
    }

    if (lookup.id) {
      // Turned out to already exist after all -- e.g. a race against the
      // caller's local getAuthors() check, or Readarr's own orphaned-
      // AuthorMetadata quirk (see this file's header) hiding it from a
      // plain name match. Handle it exactly like an already-known author,
      // just with no response left to send.
      if (!target) {
        const readarrAuthor = await readarr.api.getAuthor(lookup.id);
        const books = await readarr.api.getBooks(lookup.id);
        const unmonitoredBookIds = books
          .filter((b) => !b.monitored)
          .map((b) => b.id);
        if (
          !readarrAuthor.monitored ||
          readarrAuthor.monitorNewItems === 'none'
        ) {
          await readarr.api.setAuthorMonitored(readarrAuthor, true, 'all');
        }
        if (unmonitoredBookIds.length) {
          await readarr.api.monitorBooks(unmonitoredBookIds, true);
          await readarr.api.searchBooks(unmonitoredBookIds);
        }
        logger.info(
          `Expanded author "${lookup.authorName}" to monitor its remaining books via Readarr (background)`,
          { label: 'Books', userId }
        );
        return;
      }

      scheduleBackgroundBookMatch(readarr, lookup.id, target, userId);
      return;
    }

    // Genuinely new to Readarr.
    if (target) {
      scheduleBackgroundAuthorAddAndMatch(readarr, lookup, target, userId);
      return;
    }

    const metadataProfiles = await readarr.api.getMetadataProfiles();
    const added = await addOrFindAuthor(readarr, {
      author: lookup,
      qualityProfileId: readarr.settings.activeProfileId,
      metadataProfileId: metadataProfiles[0]?.id ?? 1,
      rootFolderPath: readarr.settings.activeDirectory,
      tags: readarr.settings.tags,
    });
    logger.info(
      `Requested author "${added.authorName}" via Readarr (background)`,
      { label: 'Books', userId }
    );
  })().catch((e) => {
    logger.warn('Book request: background author lookup/add/match failed', {
      label: 'Books',
      authorName,
      title: target?.title,
      errorMessage: e.message,
    });
  });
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
  // Whether this candidate has a real, displayable image -- a real author
  // photo, or a real book cover. Used only to rank results (poster-having
  // candidates first); never dropped for lacking one, since an author
  // search should still surface a real author even with no Open Library
  // photo on file.
  hasPhoto?: boolean;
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

    // Each source is capped to half the final page BEFORE merging, not
    // after. searchAuthors/searchWorks each independently request up to 20
    // results from Open Library -- a query that's really a book/series
    // title (e.g. "Harry Potter") can return a full 20 noisy author-name
    // hits (people/imprints whose name merely contains those words) while
    // the real author (J. K. Rowling) only ever surfaces via searchWorks.
    // Inserting all of `authors` first and slicing the combined map to 20
    // afterward let that noise crowd out every book-title match before the
    // cap was ever applied. Capping each side to 10 up front guarantees
    // book-title matches always get room, regardless of how many author-name
    // hits came back.
    // Open Library's author-name search returns plenty of real authors --
    // real work_count, real top_work -- who just happen to share the
    // literal name in the query (a Scottish legal historian named "Harry
    // Potter" is a real, distinct person from the novelist). Filtering by
    // work_count/top_work doesn't help: these are genuine records, not
    // empty ones. What actually makes them bad results is that almost none
    // of them have a real author photo, so they render as blank cards. Grab
    // a few extra candidates (most will be filtered out) and keep only
    // ones with a real photo on file.
    const authorCandidates = authors.slice(0, 15);
    const authorPhotoChecks = await Promise.all(
      authorCandidates.map((a) => hasRealAuthorPhoto(a.key))
    );
    const authorHasPhoto = new Map(
      authorCandidates.map((a, i) => [a.key, authorPhotoChecks[i]])
    );
    // Rank photo-having authors first rather than dropping the rest --
    // author-name search should still return a real author even when Open
    // Library has no picture for them, just ranked behind ones that do.
    // Array.prototype.sort is stable, so relevance order within each group
    // (has-photo / no-photo) is preserved.
    const cappedAuthors = [...authorCandidates]
      .sort(
        (a, b) =>
          Number(authorHasPhoto.get(b.key)) - Number(authorHasPhoto.get(a.key))
      )
      .slice(0, 10);
    const cappedWorkDocs = workDocs.slice(0, 10);

    // Interleave the two ranked lists instead of inserting all author
    // matches before any book-title match. Each source is already ranked
    // by Open Library's own relevance within itself, but author-name
    // relevance and book-title relevance aren't comparable across sources
    // -- "all authors first" previously meant a query that's really a book
    // title (e.g. "Harry Potter") buried its correct, highly-relevant
    // searchWorks hit (J. K. Rowling / Harry Potter and the Philosopher's
    // Stone, already Open Library's #1 title-search result) behind up to
    // 10 unrelated people/imprints whose name merely contains those words.
    // Round-robin merging surfaces the best hit from whichever source
    // found it, instead of privileging one source's noise over the other's
    // signal.
    const maxLen = Math.max(cappedAuthors.length, cappedWorkDocs.length);
    for (let i = 0; i < maxLen; i++) {
      const author = cappedAuthors[i];
      if (author && !candidatesByAuthor.has(author.key)) {
        candidatesByAuthor.set(author.key, {
          olid: author.key,
          name: author.name,
          birthDate: author.birth_date,
          topWork: author.top_work,
          workCount: author.work_count,
          matchType: 'author',
          hasPhoto: authorHasPhoto.get(author.key) ?? false,
        });
      }

      const doc = cappedWorkDocs[i];
      const olid = doc?.author_key?.[0];
      const name = doc?.author_name?.[0];
      if (doc && olid && name && !candidatesByAuthor.has(olid)) {
        candidatesByAuthor.set(olid, {
          olid,
          name,
          matchType: 'book',
          matchTitle: doc.title,
          matchCoverId: doc.cover_i,
          hasPhoto: typeof doc.cover_i === 'number',
        });
      }
    }

    // Final ranking: candidates with a real poster/photo go first: a blank
    // card never crowds out a usable one, but nothing found by the search
    // is thrown away. Sort is stable, so the interleaved relevance order
    // above still decides ties within each group.
    const top = Array.from(candidatesByAuthor.values())
      .sort((a, b) => Number(b.hasPhoto) - Number(a.hasPhoto))
      .slice(0, 20);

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

type BookStatus = 'available' | 'downloading' | 'requested' | 'none';

function hasFile(book?: ReadarrBook): boolean {
  return !!book?.statistics?.bookFileCount;
}

function bookIsAdded(book?: ReadarrBook): boolean {
  return !!book?.monitored || hasFile(book);
}

function bookStatus(book?: ReadarrBook, queued?: Set<number>): BookStatus {
  if (!book) {
    return 'none';
  }
  if (hasFile(book)) {
    return 'available';
  }
  if (queued?.has(book.id)) {
    return 'downloading';
  }
  return book.monitored ? 'requested' : 'none';
}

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
    const servers = await Promise.all(
      getBookServers().map(async (readarr) => {
        const { name } = readarr.settings;
        try {
          const existingAuthor = pickBestAuthorMatch(
            author.name,
            await readarr.api.getAuthors()
          );
          if (!existingAuthor) {
            return { name, hasAuthor: false, books: [] as ReadarrBook[] };
          }
          const [books, queued] = await Promise.all([
            readarr.api.getBooks(existingAuthor.id),
            readarr.api.getQueuedBookIds(),
          ]);
          return { name, hasAuthor: true, books, queued };
        } catch (e) {
          // Don't fail the whole author page just because the live Readarr
          // status check failed -- same tolerance music.ts's artist page has.
          logger.warn('Failed to check Readarr for an existing author', {
            label: 'Books',
            server: name,
            errorMessage: e.message,
          });
          return { name, hasAuthor: false, books: [] as ReadarrBook[] };
        }
      })
    );

    // Open Library has the odd work with no title; there is nothing to show
    // or request for those.
    const sortedWorks = works.filter((work) => work.title).sort((a, b) =>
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
        const matches = servers.map((server) => ({
          server,
          book: findMatchingBook(server.books, work.title),
        }));
        const seriesTitle = matches.find((m) => m.book?.seriesTitle)?.book
          ?.seriesTitle;
        return {
          id: work.key,
          title: work.title,
          firstPublishDate: work.first_publish_date,
          coverUrl: work.covers?.[0]
            ? openLibraryCoverUrl(work.covers[0])
            : undefined,
          // Only once every server has it: a book that is there as an
          // audiobook can still be requested to get the ebook.
          alreadyAdded:
            matches.length > 0 && matches.every((m) => bookIsAdded(m.book)),
          formats: matches.map(({ server, book }) => ({
            name: server.name,
            status: bookStatus(book, server.queued),
          })),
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
          seriesTitle: seriesTitle
            ? primarySeriesName(seriesTitle)
            : undefined,
        };
      }),
      canRequest: servers.length > 0,
      alreadyAdded: servers.length > 0 && servers.every((s) => s.hasAuthor),
    });
  } catch (e) {
    logger.error('Failed to retrieve Open Library author', {
      label: 'Books',
      errorMessage: e.message,
    });
    next({ status: 500, message: 'Failed to retrieve author' });
  }
});

type RequestOutcome = 'requested' | 'alreadyAdded' | 'notFound' | 'failed';

async function requestFromServer(
  readarr: BookServer,
  authorName: string,
  target: BookTarget | undefined,
  userId: number | undefined
): Promise<RequestOutcome> {
  // Fast path (2026-12-23, Frankl incident part 2): check Readarr's
  // own local database first -- no external Goodreads proxy call --
  // using the same surname-matching scorer used for Readarr's own
  // /author/lookup results. Only when nothing local matches do we ever
  // call the slow, Goodreads-backed lookupAuthorByName, and even then
  // only in the background (see scheduleBackgroundAuthorLookupAddAndMatch
  // below): that lookup alone has been observed taking up to Readarr's
  // own 60s axios timeout, well past the Jellyfin Enhanced plugin's 45s
  // HttpClient.Timeout.
  const localAuthors = await readarr.api.getAuthors();
  const localMatch = pickBestAuthorMatch(authorName, localAuthors);

  if (!localMatch) {
    scheduleBackgroundAuthorLookupAddAndMatch(
      readarr,
      authorName,
      target,
      userId
    );
    logger.info(
      target
        ? `Requested book "${target.title}" by "${authorName}" via ${readarr.settings.name} (resolving author in the background)`
        : `Requested author "${authorName}" via ${readarr.settings.name} (resolving in the background)`,
      { label: 'Books', userId }
    );
    return 'requested';
  }

  const authorId = localMatch.id;

  if (!target) {
    // Already exists in Readarr -- but possibly only because an
    // earlier book-level request added it with monitor: 'none' and
    // just that one book monitored. Same expand-what's-unmonitored
    // logic as music.ts's whole-artist branch.
    const books = await readarr.api.getBooks(authorId);
    const unmonitoredBookIds = books
      .filter((b) => !b.monitored)
      .map((b) => b.id);

    const watchesNewBooks =
      localMatch.monitored && localMatch.monitorNewItems !== 'none';

    if (watchesNewBooks && !unmonitoredBookIds.length) {
      return 'alreadyAdded';
    }

    if (!watchesNewBooks) {
      await readarr.api.setAuthorMonitored(localMatch, true, 'all');
    }
    if (unmonitoredBookIds.length) {
      await readarr.api.monitorBooks(unmonitoredBookIds, true);
      await readarr.api.searchBooks(unmonitoredBookIds);
    }

    logger.info(
      `Expanded author "${localMatch.authorName}" to monitor its remaining books via ${readarr.settings.name}`,
      { label: 'Books', userId }
    );

    return 'requested';
  }

  // Book-level request, author already known locally -- its catalog is
  // already populated by Readarr, so this stays synchronous and fast.
  const BOOK_LIST_RETRY_DELAYS_MS = [0, 1000, 2000, 3000, 5000];
  let outcome:
    | { status: 'found'; result: NonNullable<Awaited<ReturnType<typeof applyMonitoring>>> }
    | { status: 'not_found' } = { status: 'not_found' };
  for (const delayMs of BOOK_LIST_RETRY_DELAYS_MS) {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    const books = await readarr.api.getBooks(authorId);
    if (!findMatchingBook(books, target.title)) continue;
    const attempt = await applyMonitoring(readarr, authorId, target, {
      unmonitorOthers: false,
    });
    if (attempt) {
      outcome = { status: 'found', result: attempt };
      break;
    }
  }

  if (outcome.status === 'not_found') {
    return 'notFound';
  }

  const { result } = outcome;

  if (!result.newlyMonitoredCount) {
    // Every target book (the clicked one, and the rest of its series)
    // was already monitored -- nothing new to do.
    return 'alreadyAdded';
  }

  scheduleMonitoringReassert(readarr, authorId, target);

  const seriesNote =
    result.seriesSize > 1
      ? ` (entire "${primarySeriesName(
          result.book.seriesTitle ?? ''
        )}" series, ${result.seriesSize} books)`
      : '';
  logger.info(
    `Requested book "${result.book.title}" by "${localMatch.authorName}" via ${readarr.settings.name}${seriesNote}`,
    { label: 'Books', userId }
  );

  return 'requested';
}

booksRoutes.post(
  '/request',
  isAuthenticated(Permission.REQUEST),
  async (req, res, next) => {
    const servers = getBookServers();

    if (!servers.length) {
      return next({
        status: 412,
        message: 'No Readarr server is configured',
      });
    }

    // title (an Open Library work title), when present, requests just that
    // one book instead of the author's whole bibliography -- the
    // book-level request granularity, mirroring music.ts's albumId. Omitted:
    // request everything by this author. series widens a title to the whole
    // series it belongs to.
    const { authorName, title, series } = req.body as {
      authorName: string;
      title?: string;
      series?: boolean;
    };
    const target = title ? { title, wholeSeries: series === true } : undefined;

    // Each server is independent: one being down, or not knowing the book,
    // must not stop the other format from being requested.
    const formats = await Promise.all(
      servers.map(async (readarr) => {
        const { name } = readarr.settings;
        try {
          return {
            name,
            outcome: await requestFromServer(
              readarr,
              authorName,
              target,
              req.user?.id
            ),
          };
        } catch (e) {
          logger.error('Failed to request author/book via Readarr', {
            label: 'Books',
            server: name,
            errorMessage: e.message,
          });
          return { name, outcome: 'failed' as const };
        }
      })
    );
    const any = (outcome: RequestOutcome) =>
      formats.some((f) => f.outcome === outcome);

    if (any('requested')) {
      return res.status(201).json({ alreadyAdded: false, formats });
    }
    if (any('failed')) {
      return next({
        status: 500,
        message: 'Failed to add author/book to Readarr',
      });
    }
    if (any('notFound')) {
      return next({
        status: 404,
        message: "Readarr's metadata provider has no match for this book",
      });
    }
    return res.status(200).json({ alreadyAdded: true, formats });
  }
);

export default booksRoutes;
