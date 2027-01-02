/**
 * The site's one entrance motion: an image-bearing item below the first
 * screen rises 24px and fades in over 750ms as it is scrolled to, items
 * arriving together following each other in reading order 80ms apart,
 * captions and words 150ms behind their image. Large single images rise
 * less, more slowly. Each item once per visit; never on Back/Forward or
 * under reduced motion.
 *
 * Whatever is on the first screen is never hidden or animated: it shows as
 * soon as its bytes arrive (docs/decisions.md, 2027-01-02). Only this
 * script hides anything, and only out of sight, so a failure here can't
 * leave the page blank.
 *
 * Opacity and transform only, through the Web Animations API; the rise is
 * added to an item's own transform (`composite: 'add'`), so the photo
 * grid's masonry positions are never disturbed. An item waits for its
 * image (at most 1.2s) so a blank box never fades in. Lightboxes, the
 * Pick dialog and Exhibition keep their own transitions.
 */

const TARGETS =
  ':is([data-grid], [data-saved-grid], [data-share-grid]) > [data-photo-id], .film-card:not(.film-pick-card), .tune, .archive-entry';
/** What follows its image a beat later. */
const FOLLOWERS = 'figcaption, .frame-mark, .film-card-body, .tune-meta, .archive-entry-mark';

const DURATION = 750;
const STAGGER = 80;
const MAX_STEPS = 8;
const RISE = 24;
const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const IMAGE_WAIT = 1200;

/** Resolves once the item's image can be shown (or after IMAGE_WAIT). */
function ready(item: Element): Promise<void> {
  const img = item.querySelector('img');
  if (img === null || (img.complete && img.naturalWidth > 0)) return Promise.resolve();
  return new Promise((done) => {
    const finish = (): void => {
      clearTimeout(timer);
      done();
    };
    const timer = setTimeout(finish, IMAGE_WAIT);
    img.addEventListener('load', finish, { once: true });
    img.addEventListener('error', finish, { once: true });
  });
}

function reveal(item: HTMLElement, step: number): void {
  const large = item.getBoundingClientRect().width > window.innerWidth * 0.6;
  const duration = large ? DURATION + 200 : DURATION;
  const rise = large ? RISE * 0.6 : RISE;
  const delay = Math.min(step, MAX_STEPS) * STAGGER;
  item.classList.remove('is-waiting');
  item.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration,
    delay,
    easing: EASE,
    fill: 'backwards',
  });
  item.animate([{ transform: `translateY(${String(rise)}px)` }, { transform: 'translateY(0)' }], {
    duration,
    delay,
    easing: EASE,
    fill: 'backwards',
    composite: 'add',
  });
  for (const follower of item.querySelectorAll<HTMLElement>(FOLLOWERS)) {
    follower.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: duration * 0.8,
      delay: delay + 150,
      easing: EASE,
      fill: 'backwards',
    });
  }
}

const arrival = performance.getEntriesByType('navigation')[0] as
  PerformanceNavigationTiming | undefined;
if (!matchMedia('(prefers-reduced-motion: reduce)').matches && arrival?.type !== 'back_forward') {
  const observer = new IntersectionObserver(
    (entries) => {
      // Arriving together, revealed in reading order: top to bottom, then
      // left to right.
      const arriving = entries
        .filter((entry) => entry.isIntersecting)
        .map((entry) => entry.target as HTMLElement)
        .sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return Math.abs(ra.top - rb.top) > 8 ? ra.top - rb.top : ra.left - rb.left;
        });
      arriving.forEach((item, step) => {
        observer.unobserve(item);
        void ready(item).then(() => reveal(item, step));
      });
    },
    { rootMargin: '0px 0px -6% 0px' },
  );
  // Every position read before any class is written: one layout, not one each.
  const below = Array.from(document.querySelectorAll<HTMLElement>(TARGETS)).filter(
    (item) => item.getBoundingClientRect().top > window.innerHeight,
  );
  for (const item of below) {
    item.classList.add('is-waiting');
    observer.observe(item);
  }
}
