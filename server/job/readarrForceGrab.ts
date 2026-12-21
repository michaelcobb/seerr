import type {
  ReadarrBook,
  ReadarrQualityProfile,
  ReadarrRelease,
} from '@server/api/servarr/readarr';
import type { RunnableScanner, StatusBase } from '@server/lib/scanners/baseScanner';
import {
  getDefaultReadarr,
  normalizeTitle,
  readDesiredMonitoring,
} from '@server/routes/books';
import logger from '@server/logger';

/**
 * Catches the specific case live-tested against Gene Kim's "The Phoenix
 * Project": Readarr's own release-name parser sometimes can't confidently
 * tie a release to a specific book ("Unable to parse books from release
 * name", "Unknown Author") even though a human glance at the title makes it
 * obvious -- and rejects it outright rather than grab the wrong thing. Its
 * own UI lets a person override that by hand (the red download arrow on a
 * rejected release in Interactive Search); this job is that same override,
 * automated, but only when OUR OWN independent title+author match is
 * confident enough that a human wouldn't hesitate either.
 *
 * Scope is deliberately narrow:
 *  - Only books in readarr-monitoring.json -- i.e. books Seerr itself asked
 *    Readarr to get, never the library at large.
 *  - Only releases rejected for a PARSE reason, never a quality/language/
 *    other rejection -- those are Readarr correctly enforcing a rule, not
 *    failing to identify the release.
 *  - Only when the release's own detected format is already allowed by the
 *    author's quality profile. A confident ID is not permission to ignore
 *    the profile (e.g. grabbing an EPUB for an audiobook-only author) --
 *    this job force-overrides Readarr's PARSING decision only, never its
 *    quality-profile decision.
 *  - The grab call itself (POST /release) does not reconfirm quality or
 *    rejection, so both checks above are this job's job to get right, not
 *    Readarr's.
 */

// Readarr's own wording for "couldn't tell which book(s) this release maps
// to" -- as opposed to a quality, language, or custom-format rejection,
// which is Readarr correctly enforcing a real rule and must never be
// bypassed here.
const PARSE_ONLY_REJECTIONS = new Set([
  'Unable to parse books from release name',
  'Unknown Author',
  'Unknown Book',
]);

const FORMAT_WORDS =
  /\b(epub|mobi|azw3?|pdf|fb2|djvu|mp3|m4b|m4a|flac|cbr|cbz|txt|docx?)\b/gi;

function stripReleaseNoise(title: string): string {
  return title
    .replace(/\[[^\]]*\]/g, ' ') // indexer tag groups: [2013, EPUB/FB2/MOBI/PDF, RUS]
    .replace(/\([^)]*\)/g, ' ') // parenthesized groups
    .replace(FORMAT_WORDS, ' ')
    .replace(/\bby\b/gi, ' ');
}

/**
 * Very strict by design (see the job-level comment): requires the author's
 * full name to appear as a clean prefix/suffix of the release's title text,
 * then requires what's left over to match the book's title EXACTLY (short
 * form, i.e. before any ": subtitle", or the full Goodreads title) -- not
 * "contains" or "starts with". This is what tells "The Phoenix Project by
 * Gene Kim EPUB" (a true match) apart from "Beyond The Phoenix Project by
 * Gene Kim EPUB" (a different book by the same author, which a looser
 * substring check would wrongly accept).
 */
function isConfidentMatch(
  releaseTitle: string,
  book: ReadarrBook,
  authorName: string
): boolean {
  const core = normalizeTitle(stripReleaseNoise(releaseTitle));
  const author = normalizeTitle(authorName);
  if (!core || !author) {
    return false;
  }

  let remainder: string | undefined;
  if (core.endsWith(` ${author}`)) {
    remainder = core.slice(0, core.length - author.length).trim();
  } else if (core.startsWith(`${author} `)) {
    remainder = core.slice(author.length).trim();
  } else if (core === author) {
    remainder = '';
  }

  if (remainder === undefined || !remainder) {
    return false; // author not cleanly identifiable in the release text
  }

  const shortTitle = normalizeTitle(book.title.split(':')[0]);
  const fullTitle = normalizeTitle(book.title);

  return remainder === shortTitle || remainder === fullTitle;
}

function isFormatAllowed(
  qualityName: string,
  profile: ReadarrQualityProfile
): boolean {
  const flat = profile.items.flatMap((item) =>
    item.items?.length ? item.items : [item]
  );
  const match = flat.find(
    (item) =>
      (item.quality?.name ?? item.name)?.toLowerCase() ===
      qualityName.toLowerCase()
  );
  return !!match?.allowed;
}

class ReadarrForceGrab implements RunnableScanner<StatusBase> {
  private running = false;
  private progress = 0;
  private total = 0;

  public status(): StatusBase {
    return { running: this.running, progress: this.progress, total: this.total };
  }

  public cancel(): void {
    this.running = false;
  }

  public async run(): Promise<void> {
    this.running = true;
    this.progress = 0;
    this.total = 0;

    try {
      const readarr = getDefaultReadarr();
      if (!readarr) {
        return;
      }

      const desired = readDesiredMonitoring();
      const authorIds = Object.keys(desired);
      this.total = authorIds.length;

      // Cache quality profiles by id for this run -- every author likely
      // shares just one or two profiles, no reason to refetch per author.
      const profileCache = new Map<number, ReadarrQualityProfile>();

      for (const authorIdStr of authorIds) {
        if (!this.running) break;
        this.progress++;

        const authorId = Number(authorIdStr);
        const bookIds = new Set(desired[authorIdStr]);

        try {
          const author = await readarr.api.getAuthor(authorId);
          const books = await readarr.api.getBooks(authorId);

          let profile = profileCache.get(author.qualityProfileId);
          if (!profile) {
            profile = await readarr.api.getQualityProfile(
              author.qualityProfileId
            );
            profileCache.set(author.qualityProfileId, profile);
          }

          const missingTargets = books.filter(
            (b) =>
              bookIds.has(b.id) &&
              b.monitored &&
              (b.statistics?.bookFileCount ?? 0) === 0
          );

          for (const book of missingTargets) {
            if (!this.running) break;

            const releases = await readarr.api.getReleases(book.id);
            const candidates = releases.filter(
              (r) =>
                r.rejected &&
                r.rejections.length > 0 &&
                r.rejections.every((reason) =>
                  PARSE_ONLY_REJECTIONS.has(reason)
                )
            );

            for (const release of candidates) {
              if (
                !isConfidentMatch(release.title, book, author.authorName)
              ) {
                continue;
              }

              const qualityName = release.quality?.quality?.name;
              if (!qualityName || !isFormatAllowed(qualityName, profile)) {
                logger.info(
                  'Readarr Force Grab: confident match skipped -- format not allowed by quality profile',
                  {
                    label: 'Readarr Force Grab',
                    book: book.title,
                    author: author.authorName,
                    release: release.title,
                    quality: qualityName,
                    profile: profile.name,
                  }
                );
                continue;
              }

              await readarr.api.grabRelease(release, book.id);
              logger.info(
                'Readarr Force Grab: overrode a parse rejection on a confidently-matched release',
                {
                  label: 'Readarr Force Grab',
                  book: book.title,
                  author: author.authorName,
                  release: release.title,
                  rejections: release.rejections,
                  quality: qualityName,
                }
              );
              // One grab per book per run is enough -- move on rather than
              // also grabbing every other candidate release for the same
              // book.
              break;
            }
          }
        } catch (e) {
          logger.warn('Readarr Force Grab: failed to process author', {
            label: 'Readarr Force Grab',
            authorId,
            errorMessage: e.message,
          });
        }
      }
    } catch (e) {
      logger.error('Readarr Force Grab: job failed', {
        label: 'Readarr Force Grab',
        errorMessage: e.message,
      });
    } finally {
      this.running = false;
    }
  }
}

const readarrForceGrab = new ReadarrForceGrab();

export default readarrForceGrab;
