# originals/

Your master photographs. Nothing in this repository modifies, commits, or
uploads them. The Film Lab's upload page can add a new roll here, never over an
existing one.

Organize them one directory per batch. The name is never a page address: trips,
places and subjects are tags, set in the editor. Inside a batch, files can sit directly in the album directory, or be split
into rolls — any subdirectory that directly holds images, at any depth:

```
originals/
  hokkaido-winter/
    001.jpg
    002.jpg
  paris-2025/
    0827/
      001.tif
    0828/
      001.tif
      002.tif
```

Nothing is hardcoded about how deep a roll sits or what it's named — `paris-2025`
above is a trip with two rolls; `hokkaido-winter` is a single roll with no
subdirectory at all, and both work the same way.

Files sort by name within a roll, and rolls sort by path; together that order
becomes the default sequence of the batch, so numbering files is how you edit
the sequence within a roll. Photo pages are shuffled on each visit, so this is
the order of the archive, and what a visitor without JavaScript sees.

`pnpm ingest` reads this directory, writes derivatives into
`generated/derivatives/`, and records what it found in `generated/albums/`.
Originals are read-only to the pipeline.

Removing a batch from here and running ingest also deletes its manifest and its
`albums/<batch>/` folder, with the captions and tags in it.

## Back these up yourself

Everything here is git-ignored, which means this repository is not a backup and
never will be. The derivatives are downsized and stripped of
metadata; they will not reconstruct your masters. If this machine dies and you
have no other copy, the photographs are gone.
