/** The CLI aliases below may choose a different model on each request. */
export function hasFixedGeminiModel(model: string | undefined): boolean {
  return !!model && !/^(?:auto(?:-.*)?|pro|flash(?:-lite)?)$/i.test(model)
}
