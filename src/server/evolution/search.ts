/** Metadata-only lexical terms. Chinese bigrams work without a language model or tokenizer dependency. */
export function searchTerms(text: string, indexing = false): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const terms = new Set<string>()
  for (const word of normalized.replace(/\p{Script=Han}/gu, ' ').match(/[\p{L}\p{N}]+/gu) ?? []) terms.add(`w:${word}`)
  for (const run of normalized.match(/\p{Script=Han}+/gu) ?? []) {
    const characters = [...run]
    if (indexing || characters.length === 1) for (const character of characters) terms.add(`h:${character}`)
    for (let index = 0; index < characters.length - 1; index++) terms.add(`h:${characters[index]}${characters[index + 1]}`)
  }
  return [...terms]
}

export function metadataTerms(name: string, summary: string): [string, number][] {
  const weights = new Map<string, number>()
  for (const [text, weight] of [[name, 5], [summary, 2]] as const) for (const term of searchTerms(text, true)) weights.set(term, (weights.get(term) ?? 0) + weight)
  return [...weights]
}
