// Pure heuristics the element picker uses to build robust selectors.
// Kept DOM-free so they're unit-testable in Node.

/**
 * Whether a class name or id looks stable enough to put in a saved rule.
 *
 * Rejects tokens that are likely regenerated on every build or page load:
 * CSS-in-JS hashes (`css-1x2y3z`, `sc-bdVaJa`, `jsx-123456`), long digit
 * runs, hex/base64-ish blobs, and framework state classes that change as
 * the user interacts (`is-active`, `hover`). A selector built from these
 * would match today and silently stop matching tomorrow.
 */
export function isStableToken(token: string): boolean {
  if (token.length < 2 || token.length > 40) return false;
  if (!/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(token)) return false;
  // Common CSS-in-JS / framework hash prefixes.
  if (/^(css|sc|jsx|emotion|styled|svelte|chakra|mui|makeStyles)-/i.test(token)) return false;
  // 4+ consecutive digits: ids like `post-123456`, `ad_83749`.
  if (/\d{4,}/.test(token)) return false;
  // Long runs without vowels or mixed-case noise → generated hash.
  if (/[a-z][A-Z][a-z][A-Z]/.test(token) && !/[-_]/.test(token)) return false;
  if (/^[a-f0-9]{6,}$/i.test(token)) return false;
  // Interaction / state classes.
  if (/^(is|has)-(active|open|visible|hover|focus|selected|loaded|hidden)$/i.test(token)) return false;
  if (/^(active|hover|focus|selected|open|visible|show|hidden|loaded)$/i.test(token)) return false;
  return true;
}

/**
 * Score for preferring one stable class over another when only a couple
 * fit: ad-ish and semantic names make clearer, more durable rules.
 */
export function tokenScore(token: string): number {
  let score = 0;
  if (/(^|[-_])(ad|ads|advert|sponsor|promo|banner|popup|modal|overlay|newsletter|cookie|consent|sticky|recommend)/i.test(token)) {
    score += 10;
  }
  score -= token.length / 10;
  return score;
}
