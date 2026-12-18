export interface PreviewNavigationTarget {
  getURL(): string
  loadURL(url: string): Promise<void>
  isDestroyed(): boolean
}

export class PreviewNavigation {
  private pendingUrl: string | undefined
  private pendingLoad: Promise<{ url: string }> | undefined
  private generation = 0

  constructor(private readonly contents: PreviewNavigationTarget) {}

  navigate(url: string, force = false): Promise<{ url: string }> {
    if (!force && this.pendingUrl === url && this.pendingLoad) return this.pendingLoad
    if (!force && !this.pendingLoad && this.contents.getURL() === url) return Promise.resolve({ url })
    const generation = ++this.generation
    this.pendingUrl = url
    // Defer the native call until pendingLoad is assigned, including synchronous
    // native failures. Only the newest load may clear shared navigation state.
    this.pendingLoad = Promise.resolve().then(() => this.contents.loadURL(url)).then(
      () => ({ url: generation !== this.generation && this.pendingUrl ? this.pendingUrl : this.displayedUrl(url) }),
      error => {
        if (generation === this.generation) throw error
        return { url: this.pendingUrl || this.displayedUrl(url) }
      },
    ).finally(() => {
      if (generation === this.generation) { this.pendingUrl = undefined; this.pendingLoad = undefined }
    })
    return this.pendingLoad
  }

  private displayedUrl(fallback: string): string { return this.contents.isDestroyed() ? fallback : this.contents.getURL() || fallback }

  reset(): void {
    this.generation += 1
    this.pendingUrl = undefined
    this.pendingLoad = undefined
  }
}
