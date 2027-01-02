import { byFilmStock, citiesOf, rollsOf } from './archive.ts';
import type { Archive, Roll } from './archive.ts';

/**
 * What a visitor calls a roll. Its scan directory is the lab's name for it
 * and never shown; this reads what the archive already knows instead. The
 * best title is where and when; without either, its number among the rolls
 * of its film.
 */
export interface RollLabel {
  /** "Taipei, December 2026", or under its film's name, "Roll 3". */
  readonly title: string;
  readonly camera: string | null;
}

/**
 * The labeled fields of a roll's notes ("Camera: Nikon F5. Location:
 * Taipei. Date: December 2026"). Only these three are ever read from
 * notes: the rest is the photographer talking to themselves.
 */
export function rollFields(notes: string): { camera?: string; location?: string; date?: string } {
  const field = (name: string): string | undefined =>
    new RegExp(
      `(?:^|[.\\n]\\s*)${name}:\\s*(.+?)\\s*(?=\\.\\s+[A-Z]\\w*:|\\.?\\s*(?:\\n|$))`,
      'i',
    ).exec(notes)?.[1];
  const [camera, location, date] = ['Camera', 'Location', 'Date'].map(field);
  return {
    ...(camera !== undefined && { camera }),
    ...(location !== undefined && { location }),
    ...(date !== undefined && { date }),
  };
}

export function rollLabel(archive: Archive, roll: Roll): RollLabel {
  const fields = rollFields(roll.roll.notes);
  // A city every frame is tagged with is where the roll was shot.
  const [first, ...others] = roll.photos;
  const city = (first ? citiesOf(archive, first) : []).find(({ tag }) =>
    others.every((photo) => photo.tags.includes(tag)),
  )?.name;
  const where = [fields.location ?? city, fields.date].filter(Boolean).join(', ');
  const siblings = rollsOf(byFilmStock(archive, roll.roll.filmStock));
  const number = siblings.findIndex((other) => other.roll === roll.roll) + 1;
  return {
    title: where || `Roll ${String(number)}`,
    camera: fields.camera ?? null,
  };
}
