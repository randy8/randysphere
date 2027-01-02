# The private area

Everything behind the scenes starts at `/private`. One password, one session
(`session.ts`), checked in `server.ts` before any private page, script or
image is served.

## How navigation works

`tools/serve/src/hub.ts` lists every tool once, in `TOOLS`. Three things are
read from it:

- **The hub**, `/private`: every tool by section, with its status and
  whatever is waiting.
- **The bar** across the top of every private page (`privateBar`): Private,
  then each tool with a `bar`, the current one marked, and Log out.
- **Where a sign-in may lead** (`PRIVATE_PAGES`): the page that was asked
  for, or `/private`. A place inside the Film Lab (`#/roll/…`) survives too.

A tool with pages of its own keeps its own masthead under the bar: the Film
Lab's Rolls, Queue, Selection, Profile and Upload; the films' pages. Inside a roll, the
Film Lab shows Rolls / roll as breadcrumbs. Public pages never have the bar.

## What there is

| Where                       | What                                                                                  | Kept in              |
| --------------------------- | ------------------------------------------------------------------------------------- | -------------------- |
| `/private`                  | The hub                                                                               |                      |
| `/private/lab/`             | Film Lab (docs/lab.md): `#/queue`, `#/selection`, `#/profile`, `#/upload`, `#/roll/…` | `private/lab/`       |
| `/private/watchlist`        | The watchlist (docs/cinema.md)                                                        | `private/cinema/`    |
| `/private/watchlist/…`      | `priorities`, `recommendations`, `taste`, `history` (docs/cinema.md)                  | `private/cinema/`    |
| `/private/letterboxd`       | Letterboxd import                                                                     | `private/cinema/`    |
| `/private/notes`            | Notes, with `/private/photos/…`                                                       | `private/notes.yaml` |
| `/private/login`, `/logout` | The session                                                                           | a signed cookie      |

Linked from the hub, with rules of their own: `/system` and
`/exposures/archives/` (public, unlisted), `/infra` (the owner's Tailscale
devices only), `/family/` and `/disc/` (their own accounts; neither links to
the other), `/trivia/` (edit keys). Tools that run only on the computer are
listed with their command: they write without signing in, so they are never
served (CLAUDE.md, invariant 9).

## Adding a tool

1. Serve it under `/private/…`, after the session check in `server.ts`.
2. Put `privateBar(pathname)` first in its `<body>`. Its stylesheet must
   name `--ink`, `--muted`, `--rule` and `--sans`.
3. Add one entry to `TOOLS`. Give it a `bar` only if it's a place of its
   own, not a page of an existing tool.
4. If it has something worth saying, add a field to `HubState` and a
   `status` or `pending` line. Read what's already stored: opening the hub
   never starts any work.
