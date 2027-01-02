/**
 * An item below the first screen rises a little and fades in as it is
 * scrolled to, once per visit. Items arriving together follow each other in
 * reading order, the last no more than 160ms after the first. Never on
 * Back/Forward or under reduced motion.
 *
 * Only the item: its picture dissolves over its placeholder by itself when
 * it has loaded (Base.astro), so nothing here waits for an image, and
 * nothing on the first screen is touched. Only this script hides an item,
 * and only out of sight, so a failure here can't leave the page blank.
 *
 * Opacity and transform only, through the Web Animations API; the rise is
 * added to an item's own transform (`composite: 'add'`), so the photo
 * grid's masonry positions are never disturbed.
 */
import { EASE, REVEAL, reducedMotion } from './motion.ts';

const TARGETS =
  ':is([data-grid], [data-saved-grid], [data-share-grid]) > [data-photo-id], .film-card:not(.film-pick-card), .tune, .archive-entry';
const STAGGER = 40;
const MAX_STEPS = 4;
const RISE = 12;

function reveal(item: HTMLElement, step: number): void {
  const timing: KeyframeAnimationOptions = {
    duration: REVEAL,
    delay: Math.min(step, MAX_STEPS) * STAGGER,
    easing: EASE,
    fill: 'backwards',
  };
  // Already on screen some other way: a shuffle brings its own fade.
  if (!item.classList.contains('is-waiting')) return;
  item.classList.remove('is-waiting');
  item.animate([{ opacity: 0 }, { opacity: 1 }], timing);
  item.animate([{ transform: `translateY(${String(RISE)}px)` }, { transform: 'translateY(0)' }], {
    ...timing,
    composite: 'add',
  });
}

const arrival = performance.getEntriesByType('navigation')[0] as
  PerformanceNavigationTiming | undefined;
if (!reducedMotion.matches && arrival?.type !== 'back_forward') {
  const observer = new IntersectionObserver((entries) => {
    // Arriving together, revealed in reading order: top to bottom, then
    // left to right.
    const arriving = entries
      .filter((entry) => entry.isIntersecting)
      .sort((a, b) => {
        const [ra, rb] = [a.boundingClientRect, b.boundingClientRect];
        return Math.abs(ra.top - rb.top) > 8 ? ra.top - rb.top : ra.left - rb.left;
      });
    arriving.forEach(({ target }, step) => {
      observer.unobserve(target);
      reveal(target as HTMLElement, step);
    });
  });
  // Every position read before any class is written: one layout, not one each.
  const below = Array.from(document.querySelectorAll<HTMLElement>(TARGETS)).filter(
    (item) => item.getBoundingClientRect().top > window.innerHeight,
  );
  for (const item of below) {
    item.classList.add('is-waiting');
    observer.observe(item);
  }
}
