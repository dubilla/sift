/**
 * Email similarity detection for pattern learning
 */

export interface EmailMetadata {
  from: string;
  subject: string | null;
  listId: string | null;
  isNoreply: boolean | null;
  hasUnsubscribe: boolean | null;
}

/**
 * Extract email address from "Name <email@domain.com>" format
 */
export function extractEmailAddress(from: string): string {
  const match = from.match(/<(.+?)>/);
  return match ? match[1] : from;
}

/**
 * Extract domain from email address
 */
export function extractDomain(email: string): string {
  const parts = email.split('@');
  return parts.length > 1 ? parts[1].toLowerCase() : '';
}

/**
 * Normalize subject for pattern matching
 * Removes common variable parts like numbers, dates, IDs
 */
export function normalizeSubject(subject: string | null): string {
  if (!subject) return '';

  return subject
    .toLowerCase()
    // Remove message IDs, ticket numbers, PR numbers, etc.
    .replace(/#\d+/g, '#NUM')
    .replace(/\b\d{4,}\b/g, 'NUM')
    // Remove dates
    .replace(/\b\d{1,2}\/\d{1,2}(\/\d{2,4})?\b/g, 'DATE')
    // Remove common variable tokens
    .replace(/\b[a-f0-9]{7,40}\b/g, 'HASH')
    .trim();
}

// Words that don't say what kind of email it is, plus normalizeSubject's placeholders
const FILLER_WORDS = [
  'a', 'an', 'the', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'at', 'for', 'from', 'with', 'by',
  'is', 'are', 'was', 'were', 'be', 'been', 'has', 'have', 'had', 'will', 'can', 'do', 'does',
  'you', 'your', 'yours', 'we', 'our', 'us', 'i', 'my', 'me', 'it', 'its', 'this', 'that',
  's', 't', 're', 've', 'll', 'fwd', 'fw', 'new', 'now', 'not', 'no', 'just', 'here',
  'NUM', 'DATE', 'HASH',
];

const NON_WORD_CHARS = new RegExp('[^\\p{L}\\p{N}]+', 'u');

function getWords(text: string): string[] {
  return text.split(NON_WORD_CHARS).filter((word) => word && !/^\d+$/.test(word));
}

/** The words of a sender's display name and domain. */
function getSenderWords(from: string): string[] {
  const name = from.replace(/<.*>/, '');
  const displayName = name.includes('@') ? '' : name;
  return getWords(`${displayName} ${extractDomain(extractEmailAddress(from))}`.toLowerCase());
}

/** Shared words as a fraction of the longer list, 0-1. */
function wordOverlap(list1: string[], list2: string[]): number {
  const words1 = new Set(list1);
  const words2 = new Set(list2);
  const total = Math.max(words1.size, words2.size);
  if (total === 0) return 0;
  return Array.from(words1).filter((word) => words2.has(word)).length / total;
}

/**
 * Calculate similarity score between two emails
 * Returns 0-1, where 1 is identical
 */
export function calculateSimilarity(email1: EmailMetadata, email2: EmailMetadata): number {
  let score = 0;
  let maxScore = 0;

  // Same sender email (high weight)
  maxScore += 50;
  const sender1 = extractEmailAddress(email1.from);
  const sender2 = extractEmailAddress(email2.from);
  if (sender1.toLowerCase() === sender2.toLowerCase()) {
    score += 50;
  } else {
    // Same domain (medium weight)
    const domain1 = extractDomain(sender1);
    const domain2 = extractDomain(sender2);
    if (domain1 && domain1 === domain2) {
      score += 20;
    }
  }

  // Same mailing list (high weight). Mail outside any list isn't marked down for it.
  const hasList = Boolean(email1.listId || email2.listId);
  if (hasList) {
    maxScore += 30;
    if (email1.listId === email2.listId) {
      score += 30;
    }
  }

  // Similar subject pattern (medium weight)
  maxScore += 20;
  const subject1 = normalizeSubject(email1.subject);
  const subject2 = normalizeSubject(email2.subject);
  if (subject1 && subject2) {
    if (hasList) {
      score += wordOverlap(subject1.split(/\s+/), subject2.split(/\s+/)) * 20;
    } else if (subject1 === subject2) {
      score += 20;
    } else {
      // Only the subject tells a sender's payment reminders from its marketing here, so
      // sharing "your", "is" or the sender's own name must not count as alike.
      const ignored = new Set([
        ...FILLER_WORDS,
        ...getSenderWords(email1.from),
        ...getSenderWords(email2.from),
      ]);
      const words1 = getWords(subject1).filter((word) => !ignored.has(word));
      const words2 = getWords(subject2).filter((word) => !ignored.has(word));
      const overlap = wordOverlap(words1, words2);
      const sharedCount = new Set(words1.filter((word) => words2.includes(word))).size;
      // One shared word among others isn't enough: "Payment received" is not "Payment due".
      if (overlap === 1 || (overlap >= 0.5 && sharedCount > 1)) score += overlap * 20;
    }
  }

  return maxScore > 0 ? score / maxScore : 0;
}

/**
 * Determine similarity threshold based on context
 * - High threshold (0.8): Very confident - same sender, plus same list or a similar subject
 * - Medium threshold (0.6): Moderate confidence - same domain/list
 * - Low threshold (0.4): Low confidence - similar patterns
 */
export const SIMILARITY_THRESHOLD = {
  HIGH: 0.8,    // Same sender plus list or subject - auto-suggest
  MEDIUM: 0.6,  // Same domain/list - show as option
  LOW: 0.4,     // Similar patterns - maybe show
};

/**
 * Check if two emails are similar enough to apply the same tag
 */
export function areSimilar(email1: EmailMetadata, email2: EmailMetadata, threshold: number = SIMILARITY_THRESHOLD.HIGH): boolean {
  return calculateSimilarity(email1, email2) >= threshold;
}
