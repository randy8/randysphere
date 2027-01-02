/**
 * How long things take, for what moves by script. Keep in step with the
 * same names in base.css (--reveal, --crossfade, --ease), which also has
 * --feedback for hover and controls. docs/decisions.md, 2027-01-02.
 */

/** A photograph appearing, or a tile scrolled to. */
export const REVEAL = 450;
/** One picture becoming another. */
export const CROSSFADE = 300;
/** Quick out of the gate, a gentle landing, no overshoot. */
export const EASE = 'cubic-bezier(0.22, 0.61, 0.36, 1)';

export const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
