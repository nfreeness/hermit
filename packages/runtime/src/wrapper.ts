/**
 * B3: CLI wrapper templates for the two supported layouts.
 *
 * - archive root (`<archive>/hermit|hermit.cmd`): uses `<dir>/node/bin/node`
 *   and `<dir>/server/src/cli/index.ts`; also accepts the installed layout
 *   when `..` is a runtime root.
 * - installed (`<home>/runtime/bin/hermit|hermit.cmd`): uses the stable links
 *   `runtime/node/current` and `runtime/current`, with cwd
 *   `runtime/current/server`; no archive copy is required.
 *
 * Invocation from another directory works through an absolute/relative path;
 * symlink invocation is followed (POSIX via readlink) when the invocation
 * directory has no valid layout. Bare PATH names without a slash must still
 * resolve to a path that contains the layout; otherwise the wrapper exits
 * 127 with a diagnostic on stderr.
 */

const POSIX_RESOLVE_SYMLINK = `resolve_symlinks() {
  SELF="$0"
  if command -v readlink >/dev/null 2>&1; then
    COUNT=0
    while [ -L "$SELF" ] && [ "$COUNT" -lt 40 ]; do
      LINK=$(readlink "$SELF") || break
      case "$LINK" in
        /*) SELF="$LINK" ;;
        *) SELF="$(dirname "$SELF")/$LINK" ;;
      esac
      COUNT=$((COUNT + 1))
    done
  fi
  DIR=$(cd "$(dirname "$SELF")" && pwd -P)
}`;

export function hermitArchiveScript(): string {
  return `#!/bin/sh
set -eu
DIR=$(cd "$(dirname "$0")" && pwd -P)
${POSIX_RESOLVE_SYMLINK}
if [ -x "$DIR/node/bin/node" ] && [ -f "$DIR/server/src/cli/index.ts" ]; then
  cd "$DIR/server"
  exec "$DIR/node/bin/node" --import tsx "$DIR/server/src/cli/index.ts" "$@"
fi
if [ -x "$DIR/../node/current/bin/node" ] && [ -f "$DIR/../current/server/src/cli/index.ts" ]; then
  cd "$DIR/../current/server"
  exec "$DIR/../node/current/bin/node" --import tsx "$DIR/../current/server/src/cli/index.ts" "$@"
fi
if [ -L "$0" ]; then
  resolve_symlinks
  if [ -x "$DIR/node/bin/node" ] && [ -f "$DIR/server/src/cli/index.ts" ]; then
    cd "$DIR/server"
    exec "$DIR/node/bin/node" --import tsx "$DIR/server/src/cli/index.ts" "$@"
  fi
  if [ -x "$DIR/../node/current/bin/node" ] && [ -f "$DIR/../current/server/src/cli/index.ts" ]; then
    cd "$DIR/../current/server"
    exec "$DIR/../node/current/bin/node" --import tsx "$DIR/../current/server/src/cli/index.ts" "$@"
  fi
fi
if [ -x "$DIR/node/bin/node" ] || [ -x "$DIR/../node/current/bin/node" ]; then
  echo "hermit: Node runtime found but CLI entry missing (server/src/cli/index.ts)" >&2
else
  echo "hermit: runtime layout not found next to $0" >&2
fi
exit 127
`;
}

export function hermitInstalledScript(): string {
  return `#!/bin/sh
set -eu
DIR=$(cd "$(dirname "$0")" && pwd -P)
${POSIX_RESOLVE_SYMLINK}
if [ ! -x "$DIR/../node/current/bin/node" ] || [ ! -f "$DIR/../current/server/src/cli/index.ts" ]; then
  if [ -L "$0" ]; then
    resolve_symlinks
  fi
fi
if [ ! -x "$DIR/../node/current/bin/node" ] || [ ! -f "$DIR/../current/server/src/cli/index.ts" ]; then
  if [ -x "$DIR/../node/current/bin/node" ]; then
    echo "hermit: installed Node runtime found but CLI entry missing (server/src/cli/index.ts)" >&2
  else
    echo "hermit: installed runtime layout not found next to $0" >&2
  fi
  exit 127
fi
cd "$DIR/../current/server"
exec "$DIR/../node/current/bin/node" --import tsx "$DIR/../current/server/src/cli/index.ts" "$@"
`;
}

export function hermitArchiveCmdScript(): string {
  return `@echo off
setlocal
set "DIR=%~dp0"
if exist "%DIR%node\\node.exe" if exist "%DIR%server\\src\\cli\\index.ts" (
  "%DIR%node\\node.exe" --import tsx "%DIR%server\\src\\cli\\index.ts" %*
  exit /b %ERRORLEVEL%
)
if exist "%DIR%..\\node\\current\\node.exe" if exist "%DIR%..\\current\\server\\src\\cli\\index.ts" (
  pushd "%DIR%..\\current\\server"
  "%DIR%..\\node\\current\\node.exe" --import tsx "%DIR%..\\current\\server\\src\\cli\\index.ts" %*
  set "CODE=%ERRORLEVEL%"
  popd
  exit /b %CODE%
)
echo hermit: runtime layout not found next to %~f0 1>&2
exit /b 127
`;
}

export function hermitInstalledCmdScript(): string {
  return `@echo off
setlocal
set "DIR=%~dp0"
if not exist "%DIR%..\\node\\current\\node.exe" goto missing
if not exist "%DIR%..\\current\\server\\src\\cli\\index.ts" goto missing
pushd "%DIR%..\\current\\server"
"%DIR%..\\node\\current\\node.exe" --import tsx "%DIR%..\\current\\server\\src\\cli\\index.ts" %*
set "CODE=%ERRORLEVEL%"
popd
exit /b %CODE%
:missing
echo hermit: installed runtime layout not found next to %~f0 1>&2
exit /b 127
`;
}

export interface WrapperScripts {
  hermit: string;
  hermitCmd: string;
}

export function archiveWrapperScripts(): WrapperScripts {
  return { hermit: hermitArchiveScript(), hermitCmd: hermitArchiveCmdScript() };
}

export function installedWrapperScripts(): WrapperScripts {
  return { hermit: hermitInstalledScript(), hermitCmd: hermitInstalledCmdScript() };
}
