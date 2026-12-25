import Badge from '@app/components/Common/Badge';
import Button from '@app/components/Common/Button';
import Header from '@app/components/Common/Header';
import LoadingSpinner from '@app/components/Common/LoadingSpinner';
import PageTitle from '@app/components/Common/PageTitle';
import useToasts from '@app/hooks/useToasts';
import defineMessages from '@app/utils/defineMessages';
import axios from 'axios';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { useIntl } from 'react-intl';

// Cloned from Music/ArtistDetails, with one real difference: books are
// requested one at a time (each has its own Request button) rather than
// only as a whole-author "Request All" action, since a reader is far more
// likely to want one specific title than an artist's entire discography is
// to only matter one album at a time. The whole-author action is still
// offered above the list for someone who really does want everything.
const messages = defineMessages('components.Books.AuthorDetails', {
  requestall: 'Request All Books',
  requestbook: 'Request',
  requestonebook: 'Request Book',
  requestseries: 'Request Series',
  requested: 'Requested',
  requesting: 'Requesting…',
  requestSuccess: '"{title}" requested successfully!',
  requestSeriesSuccess:
    'The "{series}" series was requested successfully!',
  requestAllSuccess: 'All books by {author} requested successfully!',
  requestError: 'Something went wrong requesting "{title}".',
  requestAllError: 'Something went wrong requesting books by {author}.',
  noReadarr: 'No Readarr server is configured, so books cannot be requested.',
  works: 'Books',
  noWorks: 'No books found for this author.',
  partOfSeries: 'Part of: {series}',
  formatAvailable: '{format}: ready',
  formatDownloading: '{format}: downloading',
  formatRequested: '{format}: requested',
  requestPartial: '"{title}" could not be requested from: {formats}.',
});

type FormatStatus = 'available' | 'downloading' | 'requested' | 'none';

interface RequestResponse {
  formats?: { name: string; outcome: string }[];
}

interface AuthorWork {
  id: string;
  title: string;
  firstPublishDate?: string;
  coverUrl?: string;
  alreadyAdded: boolean;
  // Only known once the book is already in Readarr's own DB -- see
  // server/routes/books.ts. When present, the whole series can be requested
  // as well as just this book.
  seriesTitle?: string;
  // One entry per Readarr server, e.g. Audiobooks and Ebooks.
  formats?: { name: string; status: FormatStatus }[];
}

interface AuthorDetailsResponse {
  olid: string;
  name: string;
  bio?: string;
  birthYear?: string;
  imageUrl?: string;
  works: AuthorWork[];
  canRequest: boolean;
  alreadyAdded: boolean;
}

// After a request, whatever was not there yet now counts as requested.
const markRequested = (
  work: AuthorWork,
  missed: string[] = []
): AuthorWork => ({
  ...work,
  alreadyAdded: !missed.length,
  formats: work.formats?.map((f) =>
    f.status === 'none' && !missed.includes(f.name)
      ? { ...f, status: 'requested' }
      : f
  ),
});

const AuthorDetails = () => {
  const intl = useIntl();
  const router = useRouter();
  const { addToast } = useToasts();
  const olid = router.query.olid as string | undefined;

  const [author, setAuthor] = useState<AuthorDetailsResponse>();
  const [isLoading, setIsLoading] = useState(true);
  const [isRequestingAll, setIsRequestingAll] = useState(false);
  const [requestingWorkId, setRequestingWorkId] = useState<string>();

  useEffect(() => {
    if (!olid) {
      return;
    }

    setIsLoading(true);
    axios
      .get<AuthorDetailsResponse>(
        `/api/v1/books/author/${encodeURIComponent(olid)}`
      )
      .then((response) => setAuthor(response.data))
      .finally(() => setIsLoading(false));
  }, [olid]);

  const requestAll = async () => {
    if (!author) {
      return;
    }

    setIsRequestingAll(true);
    try {
      await axios.post('/api/v1/books/request', { authorName: author.name });
      setAuthor({
        ...author,
        alreadyAdded: true,
        works: author.works.map((w) => markRequested(w)),
      });
      addToast(
        intl.formatMessage(messages.requestAllSuccess, {
          author: author.name,
        }),
        { appearance: 'success' }
      );
    } catch {
      addToast(
        intl.formatMessage(messages.requestAllError, {
          author: author.name,
        }),
        { appearance: 'error' }
      );
    } finally {
      setIsRequestingAll(false);
    }
  };

  const requestWork = async (work: AuthorWork, series = false) => {
    if (!author) {
      return;
    }

    setRequestingWorkId(series ? `${work.id}:series` : work.id);
    try {
      const { data } = await axios.post<RequestResponse>(
        '/api/v1/books/request',
        { authorName: author.name, title: work.title, series }
      );
      const missed = (data.formats ?? [])
        .filter((f) => f.outcome === 'failed' || f.outcome === 'notFound')
        .map((f) => f.name);
      setAuthor({
        ...author,
        works: author.works.map((w) =>
          w.id === work.id ||
          (series && w.seriesTitle === work.seriesTitle)
            ? markRequested(w, missed)
            : w
        ),
      });
      addToast(
        series
          ? intl.formatMessage(messages.requestSeriesSuccess, {
              series: work.seriesTitle,
            })
          : intl.formatMessage(messages.requestSuccess, { title: work.title }),
        { appearance: 'success' }
      );
      if (missed.length) {
        addToast(
          intl.formatMessage(messages.requestPartial, {
            title: work.title,
            formats: missed.join(', '),
          }),
          { appearance: 'warning' }
        );
      }
    } catch {
      addToast(
        intl.formatMessage(messages.requestError, { title: work.title }),
        { appearance: 'error' }
      );
    } finally {
      setRequestingWorkId(undefined);
    }
  };

  if (isLoading || !author) {
    return (
      <div className="flex justify-center py-8">
        <LoadingSpinner />
      </div>
    );
  }

  const seriesComplete = (seriesTitle: string) =>
    author.works.every(
      (w) => w.seriesTitle !== seriesTitle || w.alreadyAdded
    );

  return (
    <>
      <PageTitle title={author.name} />
      <div className="mb-5 mt-1 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          {author.imageUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={author.imageUrl}
              alt=""
              className="h-16 w-16 shrink-0 rounded-full object-cover ring-2 ring-gray-700"
            />
          )}
          <div>
            <Header>{author.name}</Header>
            {author.birthYear && (
              <div className="mt-1 text-sm uppercase text-gray-500">
                {author.birthYear}
              </div>
            )}
          </div>
        </div>
        {author.canRequest ? (
          <Button
            buttonType={author.alreadyAdded ? 'default' : 'primary'}
            disabled={author.alreadyAdded || isRequestingAll}
            onClick={requestAll}
          >
            {author.alreadyAdded
              ? intl.formatMessage(messages.requested)
              : isRequestingAll
                ? intl.formatMessage(messages.requesting)
                : intl.formatMessage(messages.requestall)}
          </Button>
        ) : (
          <span className="text-sm text-gray-400">
            {intl.formatMessage(messages.noReadarr)}
          </span>
        )}
      </div>
      {author.bio && (
        <p className="mb-6 max-w-3xl text-sm text-gray-300">{author.bio}</p>
      )}
      <h2 className="mb-2 text-xl font-bold text-white">
        {intl.formatMessage(messages.works)}
      </h2>
      {author.works.length === 0 && (
        <p className="text-gray-400">{intl.formatMessage(messages.noWorks)}</p>
      )}
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {author.works.map((work) => (
          <li
            key={work.id}
            className="flex items-center gap-3 rounded-lg bg-gray-800 p-4"
          >
            {work.coverUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={work.coverUrl}
                alt=""
                className="h-16 w-11 shrink-0 rounded object-cover"
              />
            ) : (
              <div className="h-16 w-11 shrink-0 rounded bg-gray-700" />
            )}
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium text-white">
                {work.title}
              </span>
              {work.seriesTitle ? (
                <span className="truncate text-sm text-gray-400">
                  {intl.formatMessage(messages.partOfSeries, {
                    series: work.seriesTitle,
                  })}
                </span>
              ) : (
                work.firstPublishDate && (
                  <span className="text-sm text-gray-400">
                    {work.firstPublishDate.slice(0, 4)}
                  </span>
                )
              )}
              <div className="mt-1 flex flex-wrap gap-1">
                {work.formats?.map(
                  (f) =>
                    f.status !== 'none' && (
                      <Badge
                        key={f.name}
                        badgeType={
                          f.status === 'available' ? 'success' : 'default'
                        }
                      >
                        {intl.formatMessage(
                          f.status === 'available'
                            ? messages.formatAvailable
                            : f.status === 'downloading'
                              ? messages.formatDownloading
                              : messages.formatRequested,
                          { format: f.name }
                        )}
                      </Badge>
                    )
                )}
              </div>
            </div>
            {author.canRequest && (
              <div className="flex shrink-0 flex-col gap-1">
                <Button
                  buttonType={work.alreadyAdded ? 'default' : 'primary'}
                  buttonSize="sm"
                  disabled={work.alreadyAdded || !!requestingWorkId}
                  onClick={() => requestWork(work)}
                >
                  {work.alreadyAdded
                    ? intl.formatMessage(messages.requested)
                    : requestingWorkId === work.id
                      ? intl.formatMessage(messages.requesting)
                      : work.seriesTitle
                        ? intl.formatMessage(messages.requestonebook)
                        : intl.formatMessage(messages.requestbook)}
                </Button>
                {work.seriesTitle && !seriesComplete(work.seriesTitle) && (
                  <Button
                    buttonType="primary"
                    buttonSize="sm"
                    disabled={!!requestingWorkId}
                    onClick={() => requestWork(work, true)}
                  >
                    {requestingWorkId === `${work.id}:series`
                      ? intl.formatMessage(messages.requesting)
                      : intl.formatMessage(messages.requestseries)}
                  </Button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </>
  );
};

export default AuthorDetails;
