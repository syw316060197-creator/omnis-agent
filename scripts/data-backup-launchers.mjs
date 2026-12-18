function webRuntime() {
  return [
    'where node.exe >nul 2>&1',
    'if errorlevel 1 (echo Node.js 22.13 or newer is required. & pause & exit /b 1)',
    'node.exe -e "const [major,minor]=process.versions.node.split(\'.\').map(Number);if(major<22||(major===22&&minor<13))process.exit(1)"',
    'if errorlevel 1 (echo Update Node.js to 22.13 or newer. & pause & exit /b 1)',
  ]
}

function linesFor(runtime, operation, argumentsLine, label) {
  const invoke = runtime === 'desktop'
    ? `"%~dp0OmnisAgent.exe" "%~dp0OmnisAgent-Data.mjs" ${operation} ${argumentsLine}`
    : `node.exe "%~dp0OmnisAgent-Data.mjs" ${operation} ${argumentsLine}`
  const lines = [
    '@echo off',
    'setlocal',
    'cd /d "%~dp0"',
    ...(runtime === 'web' ? webRuntime() : ['set "ELECTRON_RUN_AS_NODE=1"']),
    invoke,
    'if errorlevel 1 (',
    `  echo ${label} failed.`,
    '  pause',
    '  exit /b 1',
    ')',
    'echo.',
    'pause',
    '',
  ]
  return lines.join('\r\n')
}

function launchers(runtime) {
  return {
    'Backup-Data.cmd': linesFor(runtime, 'backup', '--output "%~1"', 'Backup'),
    'Verify-Data-Backup.cmd': linesFor(runtime, 'verify', '--backup "%~1"', 'Verification'),
    'Restore-Data.cmd': linesFor(runtime, 'restore', '--backup "%~1" --target "%~2"', 'Restore'),
  }
}

export function webDataLaunchers() { return launchers('web') }
export function desktopDataLaunchers() { return launchers('desktop') }
