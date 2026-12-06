/**
 * Font stack for SVG text rendered to PNG with sharp/librsvg.
 *
 * Latin text keeps the DejaVu Sans look that the existing layouts were tuned
 * for. Every script that DejaVu does not cover (CJK, Thai, Cyrillic, math
 * alphanumerics, emoji, ...) is supplied by Pango/fontconfig fallback from the
 * fonts installed in the Dockerfile:
 *   fonts-dejavu-core, fonts-noto-core, fonts-noto-cjk, fonts-symbola and the
 *   bundled Noto Emoji variable font under apps/bot/assets/fonts.
 *
 * Keep this list in sync with `Dockerfile`; the image build fails if coverage
 * for a representative codepoint disappears.
 */
export const SVG_FONT_FAMILY =
  "'DejaVu Sans', 'Noto Sans', 'Noto Sans CJK SC', 'Noto Sans Thai', 'Noto Sans Math', 'Noto Sans Symbols2', 'Noto Emoji', Symbola, Arial, Helvetica, sans-serif";
