import type { BrowserBounds, DesktopBridge } from '../shared/types'
import { safeWebUrl } from './state'

export function canEmbedPreview(viewportWidth: number): boolean { return viewportWidth >= 1280 }
interface PlacementState { allowed: boolean; url: string; bounds: BrowserBounds | null }
type PreviewBridge = Pick<DesktopBridge, 'browserNavigate' | 'browserHide' | 'browserInspect'>

/** Native view operations outlive Vue renders; invalidate all suspended work on hide/unmount. */
export class PreviewPlacement {
  private generation = 0
  private disposed = false
  private viewExists = false
  private navigationRequested = false
  private operation: Promise<void> = Promise.resolve()
  private hiding: Promise<void> = Promise.resolve()
  constructor(private bridge: PreviewBridge, private readState: () => PlacementState, private observedUrl: (url: string) => void) {}

  place(navigateRequested = false): Promise<void> {
    if (navigateRequested) this.navigationRequested = true
    const generation = ++this.generation
    this.operation = this.operation.catch(() => {}).then(async () => {
      const valid = () => !this.disposed && generation === this.generation && this.readState().allowed
      await this.hiding
      if (!valid()) return
      if (this.viewExists && !this.navigationRequested) {
        const observed = await this.bridge.browserInspect()
        if (!valid()) return
        const observedUrl = safeWebUrl(observed.url)
        if (observedUrl) this.observedUrl(observedUrl)
      }
      if (!valid()) return
      const state = this.readState()
      const target = safeWebUrl(state.url)
      if (!target || !state.bounds || state.bounds.width < 20 || state.bounds.height < 20) { await this.hide(); return }
      await this.bridge.browserNavigate(target, state.bounds)
      if (!valid()) {
        // A platform call may finish creating its view after the earlier hide IPC.
        await this.bridge.browserHide()
        this.viewExists = false
        return
      }
      this.viewExists = true
      this.navigationRequested = false
    })
    return this.operation
  }
  hide(): Promise<void> {
    this.generation++
    this.viewExists = false
    this.hiding = this.bridge.browserHide().catch(() => {})
    return this.hiding
  }
  dispose(): Promise<void> { this.disposed = true; return this.hide() }
}
