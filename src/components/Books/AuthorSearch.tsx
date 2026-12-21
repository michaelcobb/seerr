import Header from '@app/components/Common/Header';
import LoadingSpinner from '@app/components/Common/LoadingSpinner';
import PageTitle from '@app/components/Common/PageTitle';
import defineMessages from '@app/utils/defineMessages';
import { encodeURIExtraParams } from '@app/hooks/useDiscover';
import { MagnifyingGlassIcon } from '@heroicons/react/24/solid';
import axios from 'axios';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { useEffect, useState } from 'react';
import { useIntl } from 'react-intl';

// Cloned from Music/ArtistSearch -- see that component for the shared
// debounced-search-on-type pattern.
const messages = defineMessages('components.Books.AuthorSearch', {
  books: 'Books',
  searchAuthors: 'Search for an author or book title…',
  noResults: 'No authors found.',
  searching: 'Searching…',
  matchBook: 'Book: {title}',
});

interface BookSearchResult {
  olid: string;
  name: string;
  birthDate?: string;
  topWork?: string;
  workCount?: number;
  imageUrl?: string;
  // Why this author matched -- their own name, or one of their books (see
  // server/routes/books.ts's /search route). Undefined-safe: an older
  // cached response or a not-yet-updated server still renders fine without
  // it, just without the "Book: ..." context line.
  matchType?: 'author' | 'book';
  matchTitle?: string;
}

const AuthorSearch = () => {
  const intl = useIntl();
  const router = useRouter();
  const [query, setQuery] = useState((router.query.query as string) ?? '');
  const [results, setResults] = useState<BookSearchResult[]>();
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    if (!query.trim()) {
      setResults(undefined);
      return;
    }

    const controller = new AbortController();
    setIsLoading(true);

    const timeout = setTimeout(() => {
      // Deliberately NOT using axios's `params` option here: its default
      // serializer encodes a space as "+" (the application/x-www-form-
      // urlencoded convention), but express-openapi-validator treats a
      // literal "+" in the raw query string as an un-encoded reserved
      // character and rejects the whole request with a 400 ("must be url
      // encoded") -- confirmed live, this broke every multi-word author
      // search ("Brandon Sanderson" 400'd, "Brandon" alone was fine since
      // it has no space to mangle). encodeURIExtraParams (used by
      // useDiscover for the same reason) encodes a space as %20 instead,
      // which the validator accepts.
      axios
        .get<{ results: BookSearchResult[] }>(
          `/api/v1/books/search?query=${encodeURIExtraParams(query)}`,
          { signal: controller.signal }
        )
        .then((response) => setResults(response.data.results))
        .catch(() => undefined)
        .finally(() => setIsLoading(false));
    }, 400);

    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [query]);

  return (
    <>
      <PageTitle title={intl.formatMessage(messages.books)} />
      <div className="mb-5 mt-1">
        <Header>{intl.formatMessage(messages.books)}</Header>
      </div>
      <div className="relative mb-6 max-w-lg">
        <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3">
          <MagnifyingGlassIcon className="h-5 w-5 text-gray-400" />
        </div>
        <input
          type="text"
          className="w-full rounded-md border border-gray-600 bg-gray-800 py-2 pl-10 pr-4 text-white placeholder-gray-400 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
          placeholder={intl.formatMessage(messages.searchAuthors)}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
      </div>
      {isLoading && (
        <div className="flex justify-center py-8">
          <LoadingSpinner />
        </div>
      )}
      {!isLoading && results && results.length === 0 && (
        <p className="text-gray-400">
          {intl.formatMessage(messages.noResults)}
        </p>
      )}
      {!isLoading && results && results.length > 0 && (
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {results.map((author) => (
            <li key={author.olid}>
              <Link
                href={`/books/${encodeURIComponent(author.olid)}`}
                className="flex items-center gap-3 rounded-lg bg-gray-800 p-4 transition hover:bg-gray-700"
              >
                {author.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={author.imageUrl}
                    alt=""
                    className="h-12 w-12 shrink-0 rounded-full object-cover"
                  />
                ) : (
                  <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-amber-800 to-orange-600 text-white/85">
                    <svg
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-6 w-6"
                    >
                      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                      <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                    </svg>
                  </div>
                )}
                <div className="flex flex-col">
                  <span className="font-semibold text-white">
                    {author.name}
                  </span>
                  {author.matchType === 'book' && author.matchTitle ? (
                    <span className="text-sm text-gray-400">
                      {intl.formatMessage(messages.matchBook, {
                        title: author.matchTitle,
                      })}
                    </span>
                  ) : (
                    author.topWork && (
                      <span className="text-sm text-gray-400">
                        {author.topWork}
                      </span>
                    )
                  )}
                  <span className="mt-1 text-xs uppercase text-gray-500">
                    {[
                      author.birthDate,
                      author.workCount
                        ? `${author.workCount} works`
                        : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
};

export default AuthorSearch;
