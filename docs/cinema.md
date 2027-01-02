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

## Taste and recommendations

Claude Code reads every review and writes the analysis; the site only shows
it. No page, import or timer asks a model anything, and no key is needed.

```
/films-taste refresh, in Claude Code       .claude/skills/films-taste/SKILL.md
   │  pnpm films:taste work                → private/cinema/taste/work.json
   │  reads the reviews, writes an analysis file beside it
   │  pnpm films:taste apply <file> --mode=…   checked, then saved whole
   ▼
private/cinema/cinema.db                   live at once, no deploy
   ▼
/private/watchlist/priorities, /recommendations, /taste, /history
```

- **When**: an import that brings new, changed or removed reviews, or other
  ratings, marks the analysis out of date. The pages and the hub say so, with
  the command. Nothing runs by itself.
- **Modes**: `full` the first time, then `refresh`; `recommend` and
  `watchlist` redo only those parts; `rebuild` reads everything again.
- **Live data and answers**: production runs on this machine, so the command
  opens the same database the site does. Interested, Already seen and the
  rest, and notes, are in `work.json` the next time. Imports never touch them.
- **Checks** (`taste.ts`): every review read, every excerpt word for word in
  the review it names, every film cited watched, none recommended watched or
  refused. A film off the watchlist is looked up at TMDB by number.
- **Kept**: each analysis whole (`taste_runs`), how each review was read with
  a hash of its words (`taste_reviews`), every answer (`taste_feedback`).
  The database is copied before each save.
- **Since watched**: a film leaves the recommendations at the next import.
  History shows when, and what you made of it.
- **Columns**: suggestions only. Put in place moves films that are still in
  Someday, and never one you have placed. Next and Soon are public from the
  next deploy.
- **Links**: Letterboxd refuses automated requests, so links for films off
  the watchlist go by TMDB number and haven't been opened.

An import from before 2027-01-02 has no reviews: upload the same ZIP again,
or `pnpm films:taste reviews <zip>`.

How a review is marked (a digit for weight, a letter for tone, letters for
what it is evidence of) is in the skill.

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

`tools/serve/src/cinema/*.test.ts` (invented films and reviews only) and
`pnpm test:browser cinema`.
