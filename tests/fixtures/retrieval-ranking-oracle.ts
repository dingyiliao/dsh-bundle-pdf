import { tokenizeRetrievalText, type RetrievalChunk } from '../../src/layers/derived/content/retrieval/text.ts'
import { validateEmbeddingVector } from '../../src/layers/derived/indexing/vector.ts'
import { cosineSimilarity, type RankedChunk } from '../../src/layers/facade/search/retrieval/ranking.ts'

export interface Bm25Index {
  readonly lengths: ReadonlyMap<string, number>
  readonly postings: ReadonlyMap<string, ReadonlyMap<string, number>>
  readonly averageLength: number
}

function topRanked(scores: ReadonlyMap<string, number>, limit: number): RankedChunk[] {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Retrieval limit must be a non-negative integer.')
  return [...scores].map(([chunkId, score]) => ({ chunkId, score }))
    .sort((a, b) => b.score - a.score || (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0))
    .slice(0, limit)
}

export function createBm25Index(chunks: readonly Pick<RetrievalChunk, 'id' | 'text'>[]): Bm25Index {
  const lengths = new Map<string, number>()
  const postings = new Map<string, Map<string, number>>()
  let totalLength = 0
  for (const chunk of chunks) {
    if (lengths.has(chunk.id)) throw new Error('Duplicate retrieval chunk ID.')
    const tokens = tokenizeRetrievalText(chunk.text)
    lengths.set(chunk.id, tokens.length)
    totalLength += tokens.length
    for (const token of tokens) {
      let posting = postings.get(token)
      if (!posting) postings.set(token, posting = new Map())
      posting.set(chunk.id, (posting.get(chunk.id) ?? 0) + 1)
    }
  }
  return { lengths, postings, averageLength: totalLength / Math.max(1, chunks.length) }
}

export function searchBm25(index: Bm25Index, query: string, limit = 30): RankedChunk[] {
  const scores = new Map<string, number>()
  const k1 = 1.2
  const b = 0.75
  for (const term of new Set(tokenizeRetrievalText(query))) {
    const posting = index.postings.get(term)
    if (!posting) continue
    const idf = Math.log(1 + (index.lengths.size - posting.size + 0.5) / (posting.size + 0.5))
    for (const [id, frequency] of posting) {
      const length = index.lengths.get(id)!
      const score = idf * frequency * (k1 + 1) / (frequency + k1 * (1 - b + b * length / index.averageLength))
      scores.set(id, (scores.get(id) ?? 0) + score)
    }
  }
  return topRanked(scores, limit)
}

export function rankVectors(query: ArrayLike<number>,
  vectors: readonly { chunkId: string; vector: ArrayLike<number> }[], limit = 30): RankedChunk[] {
  validateEmbeddingVector(query)
  const scores = new Map<string, number>()
  for (const { chunkId, vector } of vectors) {
    if (scores.has(chunkId)) throw new Error('Duplicate retrieval chunk ID.')
    scores.set(chunkId, cosineSimilarity(query, vector))
  }
  return topRanked(scores, limit)
}
