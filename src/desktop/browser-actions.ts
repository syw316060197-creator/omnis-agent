import type { BrowserControlRef } from '../shared/types.js'

export type { BrowserControlRef } from '../shared/types.js'
export type BrowserScrollDirection = 'up' | 'down'

export interface BrowserActionHost {
  readControls(): Promise<unknown>
  click(ref: BrowserControlRef): Promise<void>
  focusText(ref: BrowserControlRef): Promise<void>
  insertText(value: string): Promise<void>
  scroll(direction: BrowserScrollDirection): Promise<void>
}

export interface BrowserActionContents {
  isDestroyed(): boolean
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: { code: string }[]): Promise<unknown>
  focus(): void
  insertText(value: string): Promise<void>
  sendInputEvent(event: { type: 'mouseDown' | 'mouseUp' | 'mouseWheel'; x: number; y: number; button?: 'left'; clickCount?: number; deltaX?: number; deltaY?: number }): void
}

const forbidden = /(?:password|passwd|secret|token|credential|api[ _-]?key|\b(?:auth|login|username|user name|account|otp|pin)\b|one[ _-]?time|verification|email|邮箱|密码|验证码|账号|口令|密钥)/i
const allowedRoles = new Set(['text', 'button', 'link'])
const controlScript = String.raw`(() => {
  const nodes = Array.from(document.querySelectorAll('input,textarea,button,a[href],[role="button"],[role="link"],[contenteditable="true"]')).slice(0, 80);
  const secret = /(?:password|passwd|secret|token|credential|api[ _-]?key|\b(?:auth|login|username|user name|account|otp|pin)\b|one[ _-]?time|verification|email|邮箱|密码|验证码|账号|口令|密钥)/i;
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const controls = nodes.map((node, id) => {
    const tag = node.tagName.toLowerCase();
    const type = tag === 'input' ? (node.getAttribute('type') || 'text').toLowerCase() : '';
    const editable = (tag === 'textarea' || node.isContentEditable || (tag === 'input' && ['text','search','url','number'].includes(type))) && !node.disabled && !node.readOnly;
    const clickable = tag === 'button' || (tag === 'input' && ['button','submit','reset'].includes(type)) || node.getAttribute('role') === 'button';
    const linked = (tag === 'a' && node.hasAttribute('href')) || node.getAttribute('role') === 'link';
    const role = editable ? 'text' : clickable ? 'button' : linked ? 'link' : '';
    const labelNode = node.id ? document.querySelector('label[for="' + CSS.escape(node.id) + '"]') : null;
    const labelledBy = (node.getAttribute('aria-labelledby') || '').split(/\s+/).map(key => document.getElementById(key)?.innerText || '').join(' ');
    const label = normalize(node.getAttribute('aria-label') || labelledBy || labelNode?.innerText || node.getAttribute('placeholder') || node.getAttribute('title') || (editable ? '文本框 ' + (id + 1) : tag === 'input' ? node.value : node.innerText));
    const form = node.closest('form');
    const formHasCredentials = Boolean(form?.querySelector('input[type="password"],input[autocomplete~="username"],input[autocomplete="one-time-code"]'));
    const metadata = [type,node.getAttribute('autocomplete'),node.getAttribute('name'),node.id,node.getAttribute('placeholder'),node.getAttribute('aria-label'),label].join(' ');
    const sensitive = type === 'password' || formHasCredentials || secret.test(metadata);
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && !node.disabled;
    return { id, label, role, sensitive, visible };
  });
  return controls.filter(item => item.role && item.visible);
})()`

function normalizeControls(value: unknown): BrowserControlRef[] {
  if (!Array.isArray(value)) return []
  const output: BrowserControlRef[] = []
  for (const item of value.slice(0, 80)) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    if (entry.sensitive === true || !Number.isSafeInteger(entry.id) || (entry.id as number) < 0 ||
      typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 160 ||
      !allowedRoles.has(String(entry.role)) || forbidden.test(entry.label)) continue
    output.push({ id: entry.id as number, label: entry.label.trim(), role: entry.role as BrowserControlRef['role'] })
    if (output.length === 30) break
  }
  return output
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

/** Fixed DOM operations only: page text is never parsed as selectors or executable source. */
export class ElectronBrowserActionHost implements BrowserActionHost {
  constructor(private readonly contents: BrowserActionContents, private readonly getBounds: () => { width: number; height: number }) {}

  private ensureOpen(): void { if (this.contents.isDestroyed()) throw new Error('Open the browser preview first') }

  async readControls(): Promise<unknown> {
    this.ensureOpen()
    return this.contents.executeJavaScriptInIsolatedWorld(999, [{ code: controlScript }])
  }

  async click(ref: BrowserControlRef): Promise<void> {
    this.ensureOpen()
    const result = objectValue(await this.contents.executeJavaScriptInIsolatedWorld(999, [{ code: this.resolutionScript(ref, 'click') }]))
    const bounds = this.getBounds()
    if (result.ok !== true || typeof result.x !== 'number' || typeof result.y !== 'number' ||
      !Number.isFinite(result.x) || !Number.isFinite(result.y) || result.x < 0 || result.y < 0 ||
      result.x >= bounds.width || result.y >= bounds.height) throw new Error('The selected page control changed or is outside the preview')
    this.contents.focus()
    const x = Math.floor(result.x)
    const y = Math.floor(result.y)
    this.contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    this.contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
  }

  async focusText(ref: BrowserControlRef): Promise<void> {
    this.ensureOpen()
    const result = objectValue(await this.contents.executeJavaScriptInIsolatedWorld(999, [{ code: this.resolutionScript(ref, 'type') }]))
    if (result.ok !== true) throw new Error('The selected field changed or may contain credentials; refresh the controls')
    this.contents.focus()
  }

  async insertText(value: string): Promise<void> { this.ensureOpen(); await this.contents.insertText(value) }

  async scroll(direction: BrowserScrollDirection): Promise<void> {
    if (direction !== 'up' && direction !== 'down') throw new Error('Invalid scroll direction')
    this.ensureOpen()
    const bounds = this.getBounds()
    if (bounds.width < 1 || bounds.height < 1) throw new Error('The browser preview is not visible')
    this.contents.focus()
    this.contents.sendInputEvent({ type: 'mouseWheel', x: Math.floor(bounds.width / 2), y: Math.floor(bounds.height / 2), deltaX: 0, deltaY: direction === 'down' ? -360 : 360 })
  }

  private resolutionScript(ref: BrowserControlRef, action: 'click' | 'type'): string {
    const identity = JSON.stringify(ref)
    const op = JSON.stringify(action)
    const source = String.raw`(() => {
      const identity = __IDENTITY__;
      const action = __ACTION__;
      const nodes = Array.from(document.querySelectorAll('input,textarea,button,a[href],[role="button"],[role="link"],[contenteditable="true"]'));
      const node = nodes[identity.id];
      if (!node) return { ok: false };
      const tag = node.tagName.toLowerCase();
      const type = tag === 'input' ? (node.getAttribute('type') || 'text').toLowerCase() : '';
      const editable = (tag === 'textarea' || node.isContentEditable || (tag === 'input' && ['text','search','url','number'].includes(type))) && !node.disabled && !node.readOnly;
      const clickable = tag === 'button' || (tag === 'input' && ['button','submit','reset'].includes(type)) || node.getAttribute('role') === 'button';
      const linked = (tag === 'a' && node.hasAttribute('href')) || node.getAttribute('role') === 'link';
      const role = editable ? 'text' : clickable ? 'button' : linked ? 'link' : '';
      const labelNode = node.id ? document.querySelector('label[for="' + CSS.escape(node.id) + '"]') : null;
      const labelledBy = (node.getAttribute('aria-labelledby') || '').split(/\s+/).map(key => document.getElementById(key)?.innerText || '').join(' ');
      const label = String(node.getAttribute('aria-label') || labelledBy || labelNode?.innerText || node.getAttribute('placeholder') || node.getAttribute('title') || (role === 'text' ? '文本框 ' + (identity.id + 1) : tag === 'input' ? node.value : node.innerText) || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const form = node.closest('form');
      const metadata = [type,node.getAttribute('autocomplete'),node.getAttribute('name'),node.id,node.getAttribute('placeholder'),node.getAttribute('aria-label'),label].join(' ');
      const secret = /(?:password|passwd|secret|token|credential|api[ _-]?key|\b(?:auth|login|username|user name|account|otp|pin)\b|one[ _-]?time|verification|email|邮箱|密码|验证码|账号|口令|密钥)/i;
      const sensitive = type === 'password' || Boolean(form?.querySelector('input[type="password"],input[autocomplete~="username"],input[autocomplete="one-time-code"]')) || secret.test(metadata);
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && !node.disabled;
      if (!visible || sensitive || role !== identity.role || label !== identity.label) return { ok: false };
      if (action === 'type') {
        if (role !== 'text') return { ok: false };
        node.scrollIntoView({ block: 'center', inline: 'center' });
        node.focus();
        return { ok: document.activeElement === node };
      }
      if (role === 'text') return { ok: false };
      node.scrollIntoView({ block: 'center', inline: 'center' });
      const fresh = node.getBoundingClientRect();
      return { ok: true, x: fresh.left + fresh.width / 2, y: fresh.top + fresh.height / 2 };
    })()`
    return source.replace('__IDENTITY__', identity).replace('__ACTION__', op)
  }
}

/** Validates each user-directed operation against a fresh, credential-filtered page inventory. */
export class BrowserActions {
  constructor(private readonly host: BrowserActionHost) {}

  async controls(): Promise<BrowserControlRef[]> { return normalizeControls(await this.host.readControls()) }

  async click(reference: BrowserControlRef): Promise<void> {
    const fresh = await this.requireFresh(reference)
    if (fresh.role === 'text') throw new Error('Choose a clickable control instead of a text field')
    await this.host.click(fresh)
  }

  async type(reference: BrowserControlRef, value: unknown): Promise<void> {
    const fresh = await this.requireFresh(reference)
    if (fresh.role !== 'text') throw new Error('Choose a text field')
    if (typeof value !== 'string' || value.length > 2048 || /[\r\n\t\u0000-\u001f\u007f]/.test(value)) throw new Error('Text must be a single line of at most 2048 characters')
    await this.host.focusText(fresh)
    if (value) await this.host.insertText(value)
  }

  async scroll(direction: BrowserScrollDirection): Promise<void> {
    if (direction !== 'up' && direction !== 'down') throw new Error('Invalid scroll direction')
    await this.host.scroll(direction)
  }

  private async requireFresh(reference: BrowserControlRef): Promise<BrowserControlRef> {
    if (!reference || !Number.isSafeInteger(reference.id) || reference.id < 0 || typeof reference.label !== 'string' ||
      typeof reference.role !== 'string' || !allowedRoles.has(reference.role) || forbidden.test(reference.label)) throw new Error('Invalid browser control')
    const fresh = normalizeControls(await this.host.readControls()).find(item => item.id === reference.id && item.label === reference.label && item.role === reference.role)
    if (!fresh) throw new Error('The page changed; refresh its controls and choose again')
    return fresh
  }
}
