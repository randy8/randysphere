import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { decodeIds, findPhotoPreview, findSharePreview, PREFIX_BYTES } from './share-preview.ts';

const ID_A = '0123456789abcdef';
const ID_B = 'fedcba9876543210';
const ID_MISSING = '1111111111111111';

// Same fixed-width byte-packing scheme site/src/photography/share-code.ts's
// encodeIds uses — reimplemented here (not imported, same cross-workspace
// boundary share-preview.ts itself respects) purely to build test input.
function encodeIdsForTest(ids: readonly string[], bytesPerId = 8): string {
  const bytes = new Uint8Array(ids.length * bytesPerId);
  ids.forEach((id, index) => {
    for (let i = 0; i < bytesPerId; i += 1) {
      bytes[index * bytesPerId + i] = Number.parseInt(id.slice(i * 2, i * 2 + 2), 16);
    }
  });
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The page the link opens, naming the photographs it shows. */
const PAGE = `<li data-photo-id="${ID_A}"></li><li data-photo-id="${ID_B}"></li>`;

async function fixtureAlbumsDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'share-preview-'));
  const albumsDir = join(root, 'albums');
  await mkdir(albumsDir, { recursive: true });
  await writeFile(
    join(albumsDir, 'test.json'),
    JSON.stringify({
      schemaVersion: 2,
      slug: 'test',
      photos: [
        {
          sourceId: ID_A,
          og: { format: 'jpeg', width: 1200, height: 630, bytes: 1000, key: `p/${ID_A}/og-1.jpg` },
        },
        {
          sourceId: ID_B,
          og: { format: 'jpeg', width: 1200, height: 630, bytes: 1000, key: `p/${ID_B}/og-2.jpg` },
        },
      ],
    }),
  );
  return albumsDir;
}

test('decodeIds round-trips a list encoded the same way share-code.ts does', () => {
  assert.deepEqual(decodeIds(encodeIdsForTest([ID_A, ID_B])), [ID_A, ID_B]);
});

test('a link naming one real photograph resolves to its own OG crop', async () => {
  const albumsDir = await fixtureAlbumsDir();
  const preview = await findSharePreview(albumsDir, PAGE, encodeIdsForTest([ID_A]));
  assert.deepEqual(preview, {
    imagePath: `/p/${ID_A}/og-1.jpg`,
    width: 1200,
    height: 630,
    count: 1,
  });
});

test('the first valid id wins when several are shared, in order', async () => {
  const albumsDir = await fixtureAlbumsDir();
  const preview = await findSharePreview(albumsDir, PAGE, encodeIdsForTest([ID_B, ID_A]));
  assert.equal(preview?.imagePath, `/p/${ID_B}/og-2.jpg`);
  assert.equal(preview?.count, 2);
});

test('a bogus id among valid ones is skipped, but still counted out of the total', async () => {
  const albumsDir = await fixtureAlbumsDir();
  const preview = await findSharePreview(albumsDir, PAGE, encodeIdsForTest([ID_MISSING, ID_A]));
  assert.equal(preview?.imagePath, `/p/${ID_A}/og-1.jpg`);
  assert.equal(preview?.count, 1);
});

test('an all-bogus link resolves to null', async () => {
  const albumsDir = await fixtureAlbumsDir();
  const preview = await findSharePreview(albumsDir, PAGE, encodeIdsForTest([ID_MISSING]));
  assert.equal(preview, null);
});

test('an empty or garbage ?s= resolves to null without throwing', async () => {
  const albumsDir = await fixtureAlbumsDir();
  assert.equal(await findSharePreview(albumsDir, PAGE, ''), null);
  assert.equal(await findSharePreview(albumsDir, PAGE, 'not valid base64url!!!'), null);
});

test('a missing albums directory resolves to null rather than throwing', async () => {
  const preview = await findSharePreview('/nonexistent/albums/dir', PAGE, encodeIdsForTest([ID_A]));
  assert.equal(preview, null);
});

test('a photo with JPEG variants previews as itself, uncropped, at its own proportions', async () => {
  const albumsDir = await mkdtemp(join(tmpdir(), 'photo-preview-'));
  const id = 'abcdefabcdef0123';
  await writeFile(
    join(albumsDir, 'portrait.json'),
    JSON.stringify({
      photos: [
        {
          sourceId: id,
          og: { key: `p/${id}/og-1.jpg`, width: 1200, height: 630 },
          variants: [
            { format: 'avif', key: `p/${id}/1280-a.avif`, width: 853, height: 1280 },
            { format: 'jpeg', key: `p/${id}/2560-b.jpg`, width: 1707, height: 2560 },
            { format: 'jpeg', key: `p/${id}/1200-c.jpg`, width: 800, height: 1200 },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(await findPhotoPreview(albumsDir, id, id), {
    imagePath: `/p/${id}/1200-c.jpg`,
    width: 800,
    height: 1200,
  });
});

test('a ?p= link of 4-byte prefixes resolves the same photographs as the full ids', async () => {
  const albumsDir = await fixtureAlbumsDir();
  const short = encodeIdsForTest([ID_B, ID_A], PREFIX_BYTES);
  const preview = await findSharePreview(albumsDir, PAGE, short, PREFIX_BYTES);
  assert.equal(preview?.count, 2);
  assert.deepEqual(
    preview,
    await findSharePreview(albumsDir, PAGE, encodeIdsForTest([ID_B, ID_A])),
  );
});

test('a photograph the page no longer shows is never previewed or counted', async () => {
  const albumsDir = await fixtureAlbumsDir();
  const page = `<li data-photo-id="${ID_A}"></li>`;
  const both = await findSharePreview(albumsDir, page, encodeIdsForTest([ID_B, ID_A]));
  assert.equal(both?.count, 1);
  assert.equal(both.imagePath, `/p/${ID_A}/og-1.jpg`);
  assert.equal(await findSharePreview(albumsDir, page, encodeIdsForTest([ID_B])), null);
  assert.equal(await findPhotoPreview(albumsDir, page, ID_B), null);
});
