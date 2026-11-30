import type { RetrievalChunk } from '../../../derived/content/retrieval/text.js'
import { validateEmbeddingVector } from '../../../derived/indexing/vector.js'
export { validateEmbeddingVector } from '../../../derived/indexing/vector.js'

export interface RankedChunk {
  chunkId: string
  /** A ranking signal, not a calibrated probability or relevance verdict. */
  score: number
}

function topRanked(scores: ReadonlyMap<string, number>, limit: number): RankedChunk[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Retrieval limit must be a non-negative integer.')
  return [...scores].map(([chunkId, score]) => ({ chunkId, score }))
    .sort((a, b) => b.score - a.score || (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0))
    .slice(0, limit)
}

/** Scaling first avoids overflow/underflow for valid finite but unnormalized vectors. */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  validateEmbeddingVector(a)
  validateEmbeddingVector(b, a.length)
  let scaleA = 0
  let scaleB = 0
  for (let index = 0; index < a.length; index++) {
    scaleA = Math.max(scaleA, Math.abs(a[index]!))
    scaleB = Math.max(scaleB, Math.abs(b[index]!))
  }
  let product = 0
  let normA = 0
  let normB = 0
  for (let index = 0; index < a.length; index++) {
    const valueA = a[index]! / scaleA
    const valueB = b[index]! / scaleB
    product += valueA * valueB
    normA += valueA * valueA
    normB += valueB * valueB
  }
  return Math.max(-1, Math.min(1, product / Math.sqrt(normA * normB)))
}

/** Fuse ordinal ranks; lexical and vector score scales must never be added together. */
export function reciprocalRankFusion(rankings: readonly (readonly RankedChunk[])[], limit = 30): RankedChunk[] {
  const scores = new Map<string, number>()
  for (const ranking of rankings) {
    const seen = new Set<string>()
    for (const { chunkId } of ranking) {
      if (seen.has(chunkId)) continue
      seen.add(chunkId)
      scores.set(chunkId, (scores.get(chunkId) ?? 0) + 1 / (60 + seen.size))
    }
  }
  return topRanked(scores, limit)
}

/**
 * Preserve branch coverage before truncating RRF: common incidental words must
 * not crowd out cross-language semantic-only hits. Reserve the first semantic
 * hit and first lexical hit, then a second semantic hit if space allows. The
 * rest follows RRF order, as does presentation of the selected candidates.
 * This is a recall safeguard, not a confidence judgment. At limit=1 only the
 * semantic leader can be protected; both branches cannot fit in one slot.
 */
export function hybridCandidates(lexical: readonly RankedChunk[], semantic: readonly RankedChunk[], limit = 30): RankedChunk[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Retrieval limit must be a non-negative integer.')
  if (!limit) return []
  const fused = reciprocalRankFusion([lexical, semantic], lexical.length + semantic.length)
  const semanticIds = [...new Set(semantic.map(hit => hit.chunkId))]
  const selected = new Set<string>()
  for (const id of [semanticIds[0], lexical[0]?.chunkId, semanticIds[1]]) {
    if (selected.size < limit && id !== undefined) selected.add(id)
  }
  for (const hit of fused) {
    if (selected.size >= limit) break
    selected.add(hit.chunkId)
  }
  return fused.filter(hit => selected.has(hit.chunkId))
}

/** Alternative representations of one block compete as one result. Choose a
 * representation using its best rank in each branch, retaining that unit's
 * distinct subranges so long native paragraphs still produce separate hits. */
export function collapseRepresentations(rankings: RankedChunk[][], chunks: readonly RetrievalChunk[]): RankedChunk[][] {
  const byId = new Map(chunks.map(chunk => [chunk.id, chunk]))
  const blocks = new Map<string, Map<string, { score: number; priority: number }>>()
  for (const ranking of rankings) {
    const seen = new Set<string>()
    for (const [rank, hit] of ranking.entries()) {
      const chunk = byId.get(hit.chunkId), representation = chunk?.representation
      if (!representation) continue
      const block = JSON.stringify([chunk.page, representation.blockId]), key = JSON.stringify([block, representation.id])
      if (seen.has(key)) continue
      seen.add(key)
      const units = blocks.get(block) ?? new Map<string, { score: number; priority: number }>()
      const value = units.get(representation.id) ?? { score: 0,
        priority: representation.kind === 'native-text' ? 0 : representation.kind === 'ocr-text' ? 1 : 2 }
      value.score += 1 / (60 + rank + 1)
      units.set(representation.id, value); blocks.set(block, units)
    }
  }
  const selected = new Map([...blocks].map(([block, units]) => [block, [...units].sort((a, b) =>
    b[1].score - a[1].score || a[1].priority - b[1].priority || a[0].localeCompare(b[0]))[0]![0]]))
  return rankings.map(ranking => ranking.filter(hit => {
    const chunk = byId.get(hit.chunkId), representation = chunk?.representation
    return !representation || selected.get(JSON.stringify([chunk.page, representation.blockId])) === representation.id
  }))
}
