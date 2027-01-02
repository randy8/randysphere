# Films: from Letterboxd to the site

```
Letterboxd export ZIP
   │  /private/letterboxd: choose it, and it's imported
   ▼
private/cinema/cinema.db     git-ignored. Every import, whole and unchanged,
   │                         plus priorities, order, notes and TMDB matches
   │  pnpm films:publish     (part of pnpm sync, so of every deploy)
   ▼
films/published.json         committed: public films only
films/tmdb.json              committed: posters and details of those films
   ▼
pnpm deploy                  /pictures/, /pictures/rewatch/, /pictures/watchlist/
```

## Updating the films

1. On Letterboxd: Settings, Data, Export. Don't unzip it.
2. At `/private/letterboxd`, choose the ZIP or drop it there. It's imported
   at once, and the page says what changed. Undo is under Recent uploads.
3. `pnpm deploy`. Nothing is public until then.

Sorting the watchlist at `/private/watchlist` is optional: unsorted films
stay in Someday, which is private. The same file twice does nothing, and an
export older than the one in use is ignored.

## Ratings

| On Letterboxd        | Means   | Where it goes                      |
| -------------------- | ------- | ---------------------------------- |
| Heart and five stars | Great   | `/pictures/`                       |
| Heart, no stars      | Good    | `/pictures/rewatch/`               |
| Watched, neither     | Bad     | Nowhere. Never leaves the database |
| Anything else        | Unclear | Ignored; never guessed             |

Five stars without a heart is the common slip. Ignored means the
film is on no public page, including one that was on Pictures before. Fix it on
Letterboxd and the next import picks it up.

## The watchlist

Next holds five, in your order; a sixth asks which one moves to Soon. Soon is
public too, newest added first. Someday is the default and is private. A note
is private unless you tick it, and shows only while its film is in Next.
Importing never changes any of this. A film you've watched leaves the list;
if it comes back, so does its priority.

## Dates

Pictures and its years use the export's rating date, Would Rewatch the first
diary entry. Films with neither are under Undated.

## Undoing an import

- From the page: Undo this import, at `/private/letterboxd`.
- From the machine: `pnpm films:imports`, then `pnpm films:undo <id>`.

Undoing keeps priorities and notes. The public pages follow on the next
deploy; `pnpm rollback` takes the site itself back at once. The database is
copied to `private/cinema-backups/` before each import and undo. Those copies
are on the same disk, so they aren't a backup against losing it.

## TMDB

Looked up after an import, only for films not known yet: four at a time, three
tries each. A failure leaves the import alone and is tried again next time.
Only a film's own title, in its own year or the year either side, is a match.
Anything else is ignored: the film is listed without a poster. The key is `TMDB_READ_ACCESS_TOKEN` in `.env`. The request
holds a film's title and year, nothing about you.

## Tests

`tools/serve/src/cinema/cinema.test.ts` (invented films only) and
`pnpm test:browser cinema`.
