export interface TextChunk {
  index: number
  start: number
  end: number
  text: string
}

/**
 * Split a full document into bounded, contiguous chunks. Unlike the old import path this
 * never discards the middle: every character is covered; adjacent chunks overlap a little
 * so facts spanning a boundary are still visible to the model.
 */
export function chunkSourceText(text: string, targetChars = 7000, overlapChars = 400): TextChunk[] {
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  if (!source.trim()) return []
  const target = Math.max(1200, Math.trunc(targetChars))
  const overlap = Math.max(0, Math.min(Math.trunc(overlapChars), Math.floor(target / 4)))
  const chunks: TextChunk[] = []
  const slices = ['\n\n', '\n', '。', '. ', '；', '; ']
  let start = 0
  while (start < source.length) {
    const hardEnd = Math.min(source.length, start + target)
    let end = hardEnd
    if (hardEnd < source.length) {
      const minEnd = start + Math.floor(target * 0.55)
      let cut = -1
      for (const sep of slices) {
        const pos = source.lastIndexOf(sep, hardEnd - 1)
        if (pos >= minEnd) { cut = pos + sep.length; break }
      }
      if (cut > start) end = Math.min(hardEnd, cut)
    }
    if (end <= start) end = hardEnd
    const slice = source.slice(start, end)
    if (slice.trim()) chunks.push({ index: chunks.length, start, end, text: slice })
    if (end >= source.length) break
    // Keep a small context overlap. Always advance so a pathological boundary can't loop.
    start = Math.max(start + 1, end - overlap)
  }
  return chunks
}
