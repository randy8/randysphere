# Checking the image pipeline by hand

`pnpm check` and `pnpm test:browser` cover nearly everything
([testing.md](testing.md)). This is the rest: what only real photographs can
show. It's worth doing after upgrading sharp, or changing
`pipeline.config.ts` or how images are encoded.

```sh
mkdir originals/test-album && cp ~/some-photos/*.jpg originals/test-album/
pnpm ingest          # encodes, writes generated/albums/test-album.json
pnpm ingest          # the second run must encode nothing
pnpm doctor
```

- A **portrait photograph from a rotated sensor** is portrait in the
  manifest's `width` and `height`.
- `exiftool generated/derivatives/p/<sourceId>/2560-*.jpg` shows **no GPS and no
  camera tags**.
- A photograph in **Adobe RGB or Display P3** isn't desaturated.
- `albums/test-album/photos.yaml` gains entries when you add a photograph, and
  **keeps your comments and alt text** when you ingest again.

To clean up, remove `originals/test-album/` and run `pnpm ingest` again, which
removes its manifest and `albums/test-album/`.

## When an install or a check fails

**`pnpm install` refuses because of the Node version.** `engine-strict` is on.
Use the version in `.node-version`.

**`pnpm install` warns about ignored build scripts.** A dependency wants to run
code at install time. Check whether the package works without it before adding
it to `onlyBuiltDependencies` in `pnpm-workspace.yaml`. Most do.

**`pnpm lint` says a file isn't included in any project.** Either it belongs in
a package's `include`, or it's a stray file.
