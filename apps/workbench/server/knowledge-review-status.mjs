export function knowledgeReviewStatus(source, review, now, proposals = []) {
  if (!source.available) return 'unavailable';
  if (review?.decision === 'withdrawn') return 'withdrawn';
  if (proposals.some(item => item.proposalKind === 'conflict' && item.sha256 === source.sha256
    && item.sourceVersion > (review?.sourceVersion ?? 0))) return 'conflict';
  if (!review) return 'unreviewed';
  if (review.path !== source.path || review.sha256 !== source.sha256 || review.sourceVersion < (source.documentVersion ?? 0)) return 'changed';
  if (review.decision === 'needs-update') return review.decision;
  return Date.parse(review.expiresAt) <= now.getTime() ? 'expired' : 'current';
}

export const knowledgeMaintainer = reviews => reviews.find(review => review.maintainer)?.maintainer ?? null;
