/**
 * Selected Work's controls — location and film-stock filters, and Shuffle —
 * all progressive enhancement over a grid that already renders complete,
 * in featuredOrder, with no script at all. With script, every visit opens
 * on a fresh random order (and Shuffle deals another); a no-JS visitor
 * gets the editorial sequence. The toolbar is server-rendered `hidden` and
 * only revealed here, so a no-JS visitor never sees a control that can't
 * do anything.
 *
 * Nothing reloads the page: shuffling rearranges the grid's own <figure>s
 * in place, and every change hands the resulting order to the lightbox
 * (setLightboxOrder), so prev/next always steps through exactly what the
 * grid shows. The filters live in `?location=<city>` and `?film=<stock>`
 * (both apply at once) so a filtered view survives a reload and can be
 * shared; the order deliberately isn't kept anywhere.
 */

import { CROSSFADE, EASE, reducedMotion } from '../layouts/motion.ts';
import { setLightboxOrder } from './lightbox.ts';
import { shuffled } from './shuffle-grid.ts';

const FILM_PARAM = 'film';
const LOCATION_PARAM = 'location';

function init(): void {
  const grid = document.querySelector<HTMLElement>('[data-grid]');
  const toolbar = document.querySelector<HTMLElement>('[data-selected-toolbar]');
  if (grid === null || toolbar === null) return;

  const select = toolbar.querySelector<HTMLSelectElement>('[data-film-filter]');
  const locationSelect = toolbar.querySelector<HTMLSelectElement>('[data-location-filter]');
  const shuffleButton = toolbar.querySelector<HTMLButtonElement>('[data-shuffle]');
  // The exhibition plays whatever the filters show.
  const exhibit = toolbar.querySelector<HTMLAnchorElement>('[data-exhibit]');
  const figures = Array.from(grid.querySelectorAll<HTMLElement>(':scope > [data-photo-id]'));

  const apply = (): void => {
    const stock = select?.value ?? '';
    const place = locationSelect?.value ?? '';
    const visible: string[] = [];
    for (const figure of Array.from(
      grid.querySelectorAll<HTMLElement>(':scope > [data-photo-id]'),
    )) {
      const shown =
        (stock === '' || figure.dataset['filmStock'] === stock) &&
        (place === '' || (figure.dataset['cities'] ?? '').split(' ').includes(place));
      figure.hidden = !shown;
      if (shown) visible.push(figure.dataset['photoId'] ?? '');
    }
    setLightboxOrder(visible);
    if (exhibit !== null) {
      const query = new URLSearchParams();
      if (place !== '') query.set('tag', place);
      if (stock !== '') query.set('film', stock);
      const search = query.toString();
      exhibit.href = `/exposures/gallery/${search === '' ? '' : `?${search}`}`;
    }
  };

  /** A new arrangement fades in over the old one's place, rather than cutting to it. */
  const rearrange = (): void => {
    apply();
    if (reducedMotion.matches) return;
    // One fade for everything now on screen, not its scrolling entrance too.
    // After the grid has placed them (its observer runs before this).
    queueMicrotask(() => {
      const arrived = figures.filter(
        (tile) => tile.getBoundingClientRect().top < window.innerHeight,
      );
      for (const tile of arrived) tile.classList.remove('is-waiting');
    });
    grid.animate([{ opacity: 0 }, { opacity: 1 }], { duration: CROSSFADE, easing: EASE });
  };

  // Each filter mirrors itself into one query parameter, so a filtered view
  // survives a reload and can be shared.
  for (const [control, param] of [
    [select, FILM_PARAM],
    [locationSelect, LOCATION_PARAM],
  ] as const) {
    if (control === null) continue;
    const requested = new URL(location.href).searchParams.get(param) ?? '';
    if (Array.from(control.options).some((option) => option.value === requested)) {
      control.value = requested;
    }
    control.addEventListener('change', () => {
      const url = new URL(location.href);
      if (control.value === '') url.searchParams.delete(param);
      else url.searchParams.set(param, control.value);
      history.replaceState(null, '', url);
      rearrange();
    });
  }

  const shuffle = (): void => {
    const opening = figures
      .filter((tile) => tile.dataset['opening'] !== undefined)
      .sort((a, b) => Number(a.dataset['opening']) - Number(b.dataset['opening']));
    const rest = figures.filter((tile) => tile.dataset['opening'] === undefined);
    grid.append(...opening, ...shuffled(rest, (tile) => Number(tile.dataset['w']) || 1));
  };
  shuffleButton?.addEventListener('click', () => {
    shuffle();
    rearrange();
  });

  // The first deal happened before the first paint (GridLayout.astro); only
  // the Shuffle button deals again.
  toolbar.hidden = false;
  apply();
}

init();
