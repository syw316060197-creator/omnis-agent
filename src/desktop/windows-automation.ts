import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DesktopControlRef, DesktopWindowTarget } from '../shared/types.js'

export interface WindowsAutomationRequest {
  action: 'windows' | 'controls' | 'snapshot' | 'click' | 'type' | 'handoff' | 'scroll'
  target?: DesktopWindowTarget
  control?: DesktopControlRef
  text?: string
  direction?: 'up' | 'down'
}
export interface WindowsAutomationRunner { run(request: WindowsAutomationRequest): Promise<unknown> }
export type LocalConfirmation = (detail: string) => Promise<boolean>

/** Keeps native process/window handles in the main process behind a short-lived, opaque selection id. */
export class DesktopWindowRegistry {
  private readonly targets = new Map<string, DesktopWindowTarget>()
  constructor(private readonly token = randomUUID) {}

  publish(value: unknown): DesktopWindowTarget[] {
    this.targets.clear()
    if (!Array.isArray(value)) return []
    return value.slice(0, 80).flatMap(item => {
      let target: DesktopWindowTarget
      try { target = validTarget(item) } catch { return [] }
      const id = this.token()
      this.targets.set(id, target)
      return [{ id, title: target.title, processName: target.processName }]
    })
  }

  resolve(value: unknown): DesktopWindowTarget {
    if (!value || typeof value !== 'object') throw new Error('Refresh the window list and select a desktop window')
    const requested = value as Partial<DesktopWindowTarget>
    const target = typeof requested.id === 'string' ? this.targets.get(requested.id) : undefined
    if (!target || requested.title !== target.title || requested.processName !== target.processName) {
      throw new Error('Refresh the window list and select a current desktop window')
    }
    return target
  }
}

const sensitive = /(?:password|passwd|secret|token|credential|api[ _-]?key|\b(?:auth|login|username|user name|account|otp|pin|email|邮箱|密码|验证码|账号|口令|密钥)\b|one[ _-]?time|verification)/i
const roles = new Set(['text', 'button', 'link', 'scroll'])

const powershellScript = [
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName UIAutomationClient',
  'Add-Type -AssemblyName UIAutomationTypes',
  '$request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())',
  '$root = [System.Windows.Automation.AutomationElement]::RootElement',
  '$trueCondition = [System.Windows.Automation.Condition]::TrueCondition',
  '$allTop = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $trueCondition)',
  'function Get-TopWindows {',
  '  $items = @()',
  '  for ($i = 0; $i -lt $allTop.Count -and $items.Count -lt 80; $i++) {',
  '    $element = $allTop.Item($i)',
  '    try { $current = $element.Current; $title = ([string]$current.Name).Trim(); $handle = [int]$current.NativeWindowHandle; $taskProcessId = [int]$current.ProcessId } catch { continue }',
  '    if (-not $title -or $title.Length -gt 160 -or $handle -le 0 -or $current.IsOffscreen -or -not $current.IsControlElement) { continue }',
  '    try { $processName = (Get-Process -Id $taskProcessId -ErrorAction Stop).ProcessName } catch { $processName = "unknown" }',
  '    $items += @{ id = $taskProcessId.ToString() + ":" + $handle.ToString(); title = $title; processName = $processName }',
  '  }',
  '  return ,$items',
  '}',
  'function Get-TargetWindow($target) {',
  '  if ($null -eq $target -or [string]$target.id -notmatch "^(\\d{1,10}):(\\d{1,12})$" -or [string]::IsNullOrWhiteSpace([string]$target.title)) { throw "Invalid window target" }',
  '  $pidText = $Matches[1]; $handleText = $Matches[2]',
  '  $candidates = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $trueCondition)',
  '  for ($i = 0; $i -lt $candidates.Count; $i++) {',
  '    $element = $candidates.Item($i)',
  '    try { $current = $element.Current } catch { continue }',
  '    if ([string]$current.ProcessId -eq $pidText -and [string]$current.NativeWindowHandle -eq $handleText -and [string]$current.Name -eq [string]$target.title -and -not $current.IsOffscreen) { return $element }',
  '  }',
  '  throw "The selected window is no longer available; select it again"',
  '}',
  'function Get-Controls($window) {',
  '  $elements = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCondition)',
  '  $items = @(); $hasSensitiveContext = $false',
  '  for ($i = 0; $i -lt $elements.Count -and $i -lt 500; $i++) {',
  '    try { $current = $elements.Item($i).Current; $metadata = "$($current.Name) $($current.AutomationId)" } catch { continue }',
  '    if ($current.IsPassword -or $metadata -match "(?i)(password|passwd|secret|token|credential|api[ _-]?key|auth|login|username|account|otp|pin|email|邮箱|密码|验证码|账号|口令|密钥|verification)") { $hasSensitiveContext = $true }',
  '  }',
  '  for ($i = 0; $i -lt $elements.Count -and $i -lt 500 -and $items.Count -lt 60; $i++) {',
  '    $element = $elements.Item($i)',
  '    try { $current = $element.Current } catch { continue }',
  '    if (-not $current.IsControlElement -or $current.IsOffscreen -or -not $current.IsEnabled) { continue }',
  '    $name = ([string]$current.Name).Trim(); $autoId = [string]$current.AutomationId; $type = $current.ControlType',
  '    $role = if ($type -eq [System.Windows.Automation.ControlType]::Edit) { "text" } elseif ($type -eq [System.Windows.Automation.ControlType]::Button) { "button" } elseif ($type -eq [System.Windows.Automation.ControlType]::Hyperlink) { "link" } else { $null }',
  '    $pattern = $null; $canScroll = $element.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$pattern) -and ($pattern.Current.VerticallyScrollable -or $pattern.Current.HorizontallyScrollable)',
  '    if (-not $role -and $canScroll) { $role = "scroll" }',
  '    if (-not $role -or $current.IsPassword -or "$name $autoId" -match "(?i)(password|passwd|secret|token|credential|api[ _-]?key|auth|login|username|account|otp|pin|email|邮箱|密码|验证码|账号|口令|密钥|verification)") { continue }',
  '    if ($role -eq "text" -and $hasSensitiveContext) { continue }',
  '    if (-not $name) { if ($role -ne "text") { continue }; $name = "文本框 " + ($items.Count + 1) }',
  '    if ($name.Length -gt 160) { continue }',
  '    $items += @{ id = $i; label = $name; role = $role }',
  '  }',
  '  return ,$items',
  '}',
  'try {',
  '  if ($request.action -eq "windows") { $result = Get-TopWindows }',
  '  elseif ($request.action -eq "controls") { $result = Get-Controls (Get-TargetWindow $request.target) }',
  '  elseif ($request.action -eq "snapshot") {',
  '    $window = Get-TargetWindow $request.target; $current = $window.Current; $targetPid = [int]$current.ProcessId',
  '    try { $processName = (Get-Process -Id $targetPid -ErrorAction Stop).ProcessName } catch { $processName = "unknown" }',
  '    $controlItems = Get-Controls $window',
  '    $result = @{ target = @{ id = [string]$request.target.id; title = [string]$current.Name; processName = $processName }; controls = $controlItems }',
  '  }',
  '  else {',
  '    $window = Get-TargetWindow $request.target; $controls = Get-Controls $window; $selected = $null',
  '    foreach ($item in $controls) { if ($item.id -eq [int]$request.control.id -and $item.label -ceq [string]$request.control.label -and $item.role -ceq [string]$request.control.role) { $selected = $item; break } }',
  '    if ($null -eq $selected) { throw "The selected control changed or may be sensitive; refresh controls and choose again" }',
  '    $element = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $trueCondition).Item([int]$selected.id)',
  '    if ($request.action -eq "click") {',
  '      if ($selected.role -eq "text" -or $selected.role -eq "scroll") { throw "Choose a button or link to click" }',
  '      $pattern = $null; if (-not $element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { throw "This control cannot be invoked" }; $pattern.Invoke()',
  '      $result = @{ ok = $true }',
    '    } elseif ($request.action -eq "type" -or $request.action -eq "handoff") {',
  '      if ($selected.role -ne "text" -or $element.Current.IsPassword) { throw "Choose a non-credential text field" }',
    "      if ($request.action -eq 'type' -and ([string]$request.text -match '[\\r\\n\\t]' -or ([string]$request.text).Length -gt 2048)) { throw 'Text must be one line of at most 2048 characters' }",
    "      if ($request.action -eq 'handoff' -and ([string]$request.text -match '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]' -or [System.Text.Encoding]::UTF8.GetByteCount([string]$request.text) -gt 524288)) { throw 'Handoff text contains unsupported control characters or exceeds 512 KiB' }",
  '      $pattern = $null; if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) -or $pattern.Current.IsReadOnly) { throw "This field cannot accept text" }; $pattern.SetValue([string]$request.text)',
  '      $result = @{ ok = $true }',
  '    } elseif ($request.action -eq "scroll") {',
  '      if ($selected.role -ne "scroll" -or @("up","down") -notcontains [string]$request.direction) { throw "Choose a scrollable control and direction" }',
  '      $pattern = $null; if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$pattern)) { throw "This control cannot be scrolled" }',
  '      $amount = if ($request.direction -eq "down") { [System.Windows.Automation.ScrollAmount]::LargeIncrement } else { [System.Windows.Automation.ScrollAmount]::LargeDecrement }',
  '      if ($pattern.Current.VerticallyScrollable) { $pattern.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, $amount) } else { $pattern.Scroll($amount, [System.Windows.Automation.ScrollAmount]::NoAmount) }',
  '      $result = @{ ok = $true }',
  '    } else { throw "Unsupported UI Automation action" }',
  '  }',
  '  [Console]::Out.Write((ConvertTo-Json -InputObject $result -Compress -Depth 5))',
  '} catch {',
  '  [Console]::Out.Write((ConvertTo-Json -InputObject @{ ok = $false; error = $_.Exception.Message } -Compress))',
  '  exit 2',
  '}',
].join('\n')

export class PowerShellWindowsAutomationRunner implements WindowsAutomationRunner {
  constructor(private readonly platform = process.platform) {}
  run(request: WindowsAutomationRequest): Promise<unknown> {
    if (this.platform !== 'win32') return Promise.reject(new Error('Windows UI Automation is available only on Windows'))
    const systemRoot = process.env.SystemRoot || process.env.WINDIR
    if (!systemRoot) return Promise.reject(new Error('Windows system directory is unavailable'))
    const windowsPowerShell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const systemModules = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')
    const temporaryDirectory = process.env.TEMP || join(systemRoot, 'Temp')
    return new Promise((resolve, reject) => {
      const encodedScript = Buffer.from(powershellScript, 'utf16le').toString('base64')
      const child = spawn(windowsPowerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encodedScript], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          SystemRoot: systemRoot, WINDIR: systemRoot,
          SystemDrive: process.env.SystemDrive || systemRoot.slice(0, 2),
          PATH: join(systemRoot, 'System32'), TEMP: temporaryDirectory, TMP: process.env.TMP || temporaryDirectory,
          PSModulePath: systemModules,
        },
      })
      let stdout = ''; let stderr = ''; let settled = false
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error); else resolve(value)
      }
      const timer = setTimeout(() => { child.kill(); finish(new Error('Windows UI Automation timed out')) }, 6000)
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { stdout += chunk; if (stdout.length > 1024 * 1024) { child.kill(); finish(new Error('Windows UI Automation returned too much data')) } })
      child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192) })
      child.on('error', cause => finish(new Error('Could not start Windows UI Automation: ' + cause.message)))
      child.on('close', code => {
        if (settled) return
        try {
          const value = JSON.parse(stdout || 'null') as unknown
          const response = value && typeof value === 'object' ? value as Record<string, unknown> : {}
          if (code !== 0 || response.ok === false) finish(new Error(typeof response.error === 'string' ? response.error : 'Windows UI Automation failed: ' + stderr.trim().slice(-500)))
          else finish(undefined, value)
        } catch (cause) { finish(cause instanceof Error ? cause : new Error('Could not read Windows UI Automation result')) }
      })
      child.stdin.on('error', cause => { if (!settled) finish(new Error('Could not send the bounded UI action: ' + cause.message)) })
      child.stdin.end(JSON.stringify(request))
    })
  }
}

function validTarget(value: unknown): DesktopWindowTarget {
  if (!value || typeof value !== 'object') throw new Error('Choose a desktop window first')
  const target = value as Partial<DesktopWindowTarget>
  if (typeof target.id !== 'string' || !/^\d{1,10}:\d{1,12}$/.test(target.id) ||
    typeof target.title !== 'string' || !target.title.trim() || target.title.length > 160 ||
    typeof target.processName !== 'string' || !/^[a-zA-Z0-9_.-]{1,80}$/.test(target.processName)) throw new Error('Choose a current, titled desktop window')
  return { id: target.id, title: target.title.trim(), processName: target.processName }
}

function safeControls(value: unknown): DesktopControlRef[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 100).flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const control = item as Partial<DesktopControlRef> & { sensitive?: unknown }
    if (control.sensitive === true || !Number.isSafeInteger(control.id) || (control.id as number) < 0 ||
      typeof control.label !== 'string' || !control.label.trim() || control.label.length > 160 ||
      typeof control.role !== 'string' || !roles.has(control.role) || sensitive.test(control.label)) return []
    return [{ id: control.id as number, label: control.label.trim(), role: control.role as DesktopControlRef['role'] }]
  }).slice(0, 30)
}

function selectedControl(value: unknown, role?: DesktopControlRef['role']): DesktopControlRef {
  if (!value || typeof value !== 'object') throw new Error('Choose one visible desktop control')
  const control = value as Partial<DesktopControlRef>
  if (!Number.isSafeInteger(control.id) || (control.id as number) < 0 || typeof control.label !== 'string' ||
    !control.label.trim() || control.label.length > 160 || typeof control.role !== 'string' ||
    !roles.has(control.role) || sensitive.test(control.label) || (role && control.role !== role)) {
    throw new Error(role === 'scroll' ? 'Choose one safe scroll control' : 'Choose one safe desktop control')
  }
  return { id: control.id as number, label: control.label.trim(), role: control.role as DesktopControlRef['role'] }
}

export class WindowsDesktopAutomation {
  constructor(private readonly runner: WindowsAutomationRunner = new PowerShellWindowsAutomationRunner(), private readonly confirm: LocalConfirmation = async () => false) {}
  async windows(): Promise<DesktopWindowTarget[]> {
    const value = await this.runner.run({ action: 'windows' })
    if (!Array.isArray(value)) return []
    return value.slice(0, 80).flatMap(item => { try { return [validTarget(item)] } catch { return [] } })
  }
  async controls(rawTarget: unknown): Promise<DesktopControlRef[]> {
    return safeControls(await this.runner.run({ action: 'controls', target: validTarget(rawTarget) }))
  }
  async click(rawTarget: unknown, rawControl: unknown): Promise<void> {
    const target = validTarget(rawTarget); const control = selectedControl(rawControl)
    if (control.role === 'text' || control.role === 'scroll') throw new Error('Choose a button or link to click')
    await this.runConfirmed({ action: 'click', target, control }, target, control, 'click')
  }
  async type(rawTarget: unknown, rawControl: unknown, text: unknown): Promise<void> {
    const target = validTarget(rawTarget); const control = selectedControl(rawControl, 'text')
    if (typeof text !== 'string' || text.length > 2048 || /[\r\n\t\u0000-\u001f\u007f]/.test(text)) throw new Error('Text must be a single line of at most 2048 characters')
    await this.runConfirmed({ action: 'type', target, control, text }, target, control, 'type', text)
  }
  async handoff(rawTarget: unknown, rawControl: unknown, title: unknown, text: unknown): Promise<void> {
    const target = validTarget(rawTarget); const control = selectedControl(rawControl, 'text')
    if (typeof title !== 'string' || !title.trim() || title.length > 200 || /[\u0000-\u001f\u007f]/.test(title)) {
      throw new Error('Choose a non-empty handoff title of at most 200 printable characters')
    }
    if (typeof text !== 'string' || !text.trim()) throw new Error('Handoff text cannot be empty')
    if (Buffer.byteLength(text, 'utf8') > 512 * 1024 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
      throw new Error('Handoff text must be printable and at most 512 KiB')
    }
    await this.runConfirmed({ action: 'handoff', target, control, text }, target, control, 'handoff', text, title.trim())
  }
  async scroll(rawTarget: unknown, rawControl: unknown, direction: unknown): Promise<void> {
    const target = validTarget(rawTarget); const control = selectedControl(rawControl, 'scroll')
    if (direction !== 'up' && direction !== 'down') throw new Error('Invalid scroll direction')
    await this.runConfirmed({ action: 'scroll', target, control, direction }, target, control, 'scroll ' + direction)
  }
  private async runConfirmed(request: WindowsAutomationRequest, target: DesktopWindowTarget, control: DesktopControlRef, action: string, text?: string, handoffTitle?: string): Promise<void> {
    const rawSnapshot = await this.runner.run({ action: 'snapshot', target })
    if (!rawSnapshot || typeof rawSnapshot !== 'object') throw new Error('The selected window could not be verified')
    const snapshot = rawSnapshot as { target?: unknown; controls?: unknown }
    let current: DesktopWindowTarget
    try { current = validTarget(snapshot.target) } catch { throw new Error('The selected window could not be verified') }
    if (current.id !== target.id || current.title !== target.title || current.processName !== target.processName) {
      throw new Error('The selected window changed; choose it again')
    }
    const currentControls = safeControls(snapshot.controls)
    if (!currentControls.some(item => item.id === control.id && item.label === control.label && item.role === control.role)) {
      throw new Error('The selected control changed; refresh controls and choose again')
    }
    const excerpt = text === undefined ? undefined : Array.from(text).slice(0, 1200).join('')
    const detail = [
      '窗口：' + target.title + '（' + target.processName + '）',
      '控件：' + control.label,
      action === 'type' ? '操作：替换此字段内容，不会提交表单' : action === 'handoff' ? '操作：交接文本到此字段，不会提交表单' : '操作：' + action,
      ...(handoffTitle === undefined ? [] : ['交接标题：' + handoffTitle]),
      ...(text === undefined ? [] : handoffTitle === undefined ? ['输入文本：' + text] : [
        `正文预览（${Array.from(text).length.toLocaleString()} 字符，${Buffer.byteLength(text, 'utf8').toLocaleString()} 字节）：`,
        excerpt!,
        ...(excerpt!.length < Array.from(text).length ? ['…其余原文也会一并交接；工作台已显示完整预览。'] : []),
      ]),
      '仅在窗口和文字均符合预期时允许这一次操作。',
    ].join('\n')
    if (!await this.confirm(detail)) throw new Error('本机操作已取消')
    await this.runner.run(request)
  }
}
