import { pickBestAuthorMatch } from '@server/api/servarr/readarr';
import type { ReadarrSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import type { Express } from 'express';
import express from 'express';
import request from 'supertest';
import booksRoutes, { findMatchingBook } from './books';

// A minimal stand-in for one Readarr server.
class FakeReadarr {
  authors: Record<string, unknown>[] = [];
  books: { id: number; authorId: number; title: string; monitored: boolean }[] =
    [];
  added: Record<string, unknown>[] = [];
  searched: number[] = [];
  down = false;
  addFails = false;
  server!: Server;

  async start() {
    const app = express();
    app.use(express.json());
    app.use((_req, res, next) =>
      this.down ? res.status(503).json({}) : next()
    );
    app.get('/api/v1/author', (_req, res) => res.json(this.authors));
    app.get('/api/v1/author/lookup', (_req, res) =>
      res.json([{ authorName: 'Frank Herbert', foreignAuthorId: '58' }])
    );
    app.get('/api/v1/author/:id', (req, res) =>
      res.json(this.authors.find((a) => a.id === Number(req.params.id)))
    );
    app.put('/api/v1/author/:id', (req, res) => res.json(req.body));
    app.get('/api/v1/metadataprofile', (_req, res) => res.json([{ id: 1 }]));
    app.post('/api/v1/author', (req, res) => {
      this.added.push(req.body);
      if (this.addFails) {
        // Added all the same, like a request that outlasted the client.
        this.knows(20, false);
        this.authors[0].foreignAuthorId = '58';
        return res.status(504).json({});
      }
      res.json({ ...req.body, id: 99 });
    });
    app.get('/api/v1/book', (_req, res) => res.json(this.books));
    app.put('/api/v1/book/monitor', (req, res) => {
      this.books
        .filter((b) => req.body.bookIds.includes(b.id))
        .forEach((b) => (b.monitored = req.body.monitored));
      res.json([]);
    });
    app.post('/api/v1/command', (req, res) => {
      this.searched.push(...req.body.bookIds);
      res.json({});
    });
    await new Promise<void>((resolve) => {
      this.server = app.listen(0, '127.0.0.1', () => resolve());
    });
  }

  settings(id: number, name: string) {
    return {
      id,
      name,
      hostname: '127.0.0.1',
      port: (this.server.address() as AddressInfo).port,
      apiKey: 'x',
      useSsl: false,
      activeProfileId: id + 1,
      activeDirectory: `/media/${name}`,
      is4k: false,
      isDefault: false,
      tags: [],
    } as unknown as ReadarrSettings;
  }

  knows(firstBookId: number, monitored: boolean) {
    this.authors = [{ id: 7, authorName: 'Frank Herbert', monitored: true }];
    this.books = ['The Dosadi Experiment', 'Soul Catcher'].map((title, i) => ({
      id: firstBookId + i,
      authorId: 7,
      title,
      monitored,
    }));
  }
}

describe('POST /books/request', () => {
  let app: Express;
  let audio: FakeReadarr;
  let ebook: FakeReadarr;
  // Stands in for the config directory, so no real files are touched.
  let files: Record<string, string>;

  before(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = {
        id: 1,
        hasPermission: () => true,
      } as unknown as typeof req.user;
      next();
    });
    app.use('/books', booksRoutes);
    app.use(
      (
        err: { status?: number; message?: string },
        _req: express.Request,
        res: express.Response,
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        _next: express.NextFunction
      ) => {
        res.status(err.status ?? 500).json({ message: err.message });
      }
    );
  });

  beforeEach(async () => {
    files = {};
    const realRead = fs.readFileSync;
    mock.method(fs, 'readFileSync', ((
      file: string,
      ...rest: [BufferEncoding]
    ) => {
      const name = path.basename(String(file));
      if (!name.startsWith('readarr-monitoring')) {
        return realRead(file, ...rest);
      }
      if (!files[name]) {
        throw new Error('ENOENT');
      }
      return files[name];
    }) as typeof fs.readFileSync);
    mock.method(fs, 'writeFileSync', ((file: string, data: string) => {
      files[path.basename(file)] = data;
    }) as typeof fs.writeFileSync);
    audio = new FakeReadarr();
    ebook = new FakeReadarr();
    await Promise.all([audio.start(), ebook.start()]);
    getSettings().readarr = [
      audio.settings(0, 'Audiobooks'),
      ebook.settings(1, 'Ebooks'),
    ];
  });

  afterEach(() => {
    mock.restoreAll();
    audio.server.close();
    ebook.server.close();
    getSettings().readarr = [];
  });

  const send = (title?: string, series?: boolean) =>
    request(app)
      .post('/books/request')
      .send({ authorName: 'Frank Herbert', title, series });

  it('requests only the chosen book, from both servers', async () => {
    audio.knows(10, false);
    ebook.knows(20, false);

    const res = await send('Soul Catcher');

    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(audio.searched, [11]);
    assert.deepStrictEqual(ebook.searched, [21]);
    assert.strictEqual(ebook.books[0].monitored, false);
  });

  it('requests the whole series only when asked to', async () => {
    const asSeries = (server: FakeReadarr) =>
      server.books.forEach((b, i) =>
        Object.assign(b, { seriesTitle: `Test Series #${i + 1}` })
      );
    audio.knows(10, false);
    ebook.knows(20, false);
    asSeries(audio);
    asSeries(ebook);

    await send('Soul Catcher');
    assert.deepStrictEqual(audio.searched, [11]);
    assert.deepStrictEqual(ebook.searched, [21]);

    await send('Soul Catcher', true);
    assert.deepStrictEqual(audio.searched, [11, 10]);
    assert.deepStrictEqual(ebook.searched, [21, 20]);
  });

  it('keeps separate monitoring files, as ids differ per server', async () => {
    audio.knows(10, false);
    ebook.knows(20, false);

    await send('Soul Catcher');

    const read = (f: string) => JSON.parse(files[f]);
    assert.deepStrictEqual(read('readarr-monitoring.json'), { 7: [11] });
    assert.deepStrictEqual(read('readarr-monitoring-1.json'), { 7: [21] });
  });

  it('still requests the ebook when the audiobook is already there', async () => {
    audio.knows(10, true);
    ebook.knows(20, false);

    const res = await send('Soul Catcher');

    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(audio.searched, []);
    assert.deepStrictEqual(ebook.searched, [21]);
  });

  it('still requests from one server when the other is down', async () => {
    audio.down = true;
    ebook.knows(20, false);

    const res = await send('Soul Catcher');

    assert.strictEqual(res.status, 201);
    assert.deepStrictEqual(res.body.formats, [
      { name: 'Audiobooks', outcome: 'failed' },
      { name: 'Ebooks', outcome: 'requested' },
    ]);
  });

  it('reports already added only when both servers have it', async () => {
    audio.knows(10, true);
    ebook.knows(20, true);

    const res = await send('Soul Catcher');

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.alreadyAdded, true);
  });

  it('fails when no server accepted it', async () => {
    audio.down = true;
    ebook.down = true;

    assert.strictEqual((await send('Soul Catcher')).status, 500);
  });

  it('adds a new author without monitoring the rest of the catalog', async () => {
    audio.knows(10, true);

    const res = await send('Soul Catcher');
    for (let i = 0; i < 50 && !ebook.added.length; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.strictEqual(res.status, 201);
    assert.strictEqual(ebook.added[0].monitorNewItems, 'none');
    assert.strictEqual(ebook.added[0].rootFolderPath, '/media/Ebooks');
    assert.strictEqual(ebook.added[0].qualityProfileId, 2);
  });

  it('monitors the book again when the first refresh drops it', async () => {
    audio.knows(10, true);
    ebook.knows(20, false);
    mock.timers.enable({ apis: ['setTimeout'] });

    try {
      await send('Soul Catcher').then((r) => r);
      ebook.books[1].monitored = false;
      mock.timers.tick(60_000);
      for (let i = 0; i < 400 && ebook.searched.length < 2; i++) {
        await new Promise((r) => setImmediate(r));
      }
      assert.strictEqual(ebook.books[1].monitored, true);
      assert.strictEqual(ebook.books[0].monitored, false);
      assert.strictEqual(audio.books[0].monitored, true);
    } finally {
      mock.timers.reset();
    }
  });

  it('carries on when adding the author timed out but worked', async () => {
    audio.knows(10, true);
    ebook.addFails = true;
    mock.timers.enable({ apis: ['setTimeout'] });

    try {
      const pending = send('Soul Catcher').then((r) => r);
      for (let i = 0; i < 400 && !ebook.searched.length; i++) {
        mock.timers.tick(1000);
        await new Promise((r) => setImmediate(r));
      }
      assert.strictEqual((await pending).status, 201);
      assert.deepStrictEqual(ebook.searched, [21]);
    } finally {
      mock.timers.reset();
    }
  });
});

describe('pickBestAuthorMatch', () => {
  const pick = (name: string, ...candidates: string[]) =>
    pickBestAuthorMatch(
      name,
      candidates.map((authorName) => ({ authorName }))
    )?.authorName;

  it('does not confuse authors who share a surname', () => {
    assert.strictEqual(pick('Brian Herbert', 'Frank Herbert'), undefined);
    assert.strictEqual(
      pick('J.R.R. Tolkien', 'Christopher Tolkien'),
      undefined
    );
  });

  it('accepts initials and spacing differences', () => {
    assert.strictEqual(pick('J. K. Rowling', 'J.K. Rowling'), 'J.K. Rowling');
    assert.strictEqual(
      pick('Viktor Emil Frankl', 'Viktor E. Frankl'),
      'Viktor E. Frankl'
    );
  });
});

describe('findMatchingBook', () => {
  const find = (title: string, ...titles: string[]) =>
    findMatchingBook(
      titles.map((t, id) => ({
        id,
        title: t,
        authorId: 1,
        foreignBookId: '',
        monitored: false,
      })),
      title
    )?.title;

  it('does not match a different book that starts the same', () => {
    assert.strictEqual(find('Dune', 'Dune Messiah'), undefined);
    assert.strictEqual(find('Dune Messiah', 'Dune'), undefined);
    assert.strictEqual(
      find('Harry Potter', 'Harry Potter and the Order of the Phoenix'),
      undefined
    );
  });

  it('does not match unrelated titles in other alphabets', () => {
    assert.strictEqual(find('כיסא פנוי', 'Dune', '哈利波特'), undefined);
    assert.strictEqual(find('哈利波特', 'Dune', '哈利波特'), '哈利波特');
  });

  it('ignores a missing subtitle, accents and curly quotes', () => {
    assert.strictEqual(
      find('The Phoenix Project', 'The Phoenix Project: A Novel About IT'),
      'The Phoenix Project: A Novel About IT'
    );
    assert.strictEqual(
      find('Dune (Deluxe Edition)', 'Dune Messiah', 'Dune'),
      'Dune'
    );
    assert.strictEqual(
      find('The Philosopher\u2019s Café', "The Philosopher's Cafe"),
      "The Philosopher's Cafe"
    );
  });
});
