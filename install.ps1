# Installs Varys for this user on Windows, with no admin rights, then starts its setup. In
# PowerShell:
#
#   irm https://janykoulen.github.io/Varys/install.ps1 | iex
#
# In a copy of Varys's repository (a clone, or its zip unpacked), double-click install.cmd, or run
# install.ps1 there: it builds and installs that copy instead.
#
# Varys goes in ~\.varys\app and the `varys` command in ~\.local\bin, which joins the user's PATH.
# It runs on the Node.js already here when that is version 22 or newer; otherwise Node 24 is
# downloaded, checked against nodejs.org's published checksums, and kept for Varys alone in
# ~\.varys\node. Running this again updates Varys in place and keeps its settings, and
# `varys uninstall` takes it out again. install.sh does the same on macOS and Linux.
#
# Written for the Windows PowerShell 5.1 every Windows 10 and 11 has; PowerShell 7 runs it too.

param(
  # Install this instead: a copy of Varys, a .tgz from `npm pack`, or any other name npm installs.
  [string]$From = $env:VARYS_FROM,
  # Stop once installed, without starting `varys setup`.
  [switch]$NoSetup,
  # Don't add ~\.local\bin to the user's PATH.
  [switch]$NoModifyPath,
  [switch]$Help
)

# Read as a file (install.cmd, `varys update`) rather than piped into the user's own PowerShell,
# where `exit` would close their window.
$asFile = $MyInvocation.MyCommand.CommandType -eq 'ExternalScript'

# Everything runs in a scope of its own, so `irm | iex` leaves nothing behind in the user's
# PowerShell but the varys command on its PATH.
try {
& {
  Set-StrictMode -Version 3
  $ErrorActionPreference = 'Stop'
  # Windows PowerShell draws a progress bar for each download that slows it down many times over.
  $ProgressPreference = 'SilentlyContinue'

  $onWindows = [IO.Path]::DirectorySeparatorChar -eq '\'
  $separator = [IO.Path]::PathSeparator
  $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  $varysHome = if ($env:VARYS_HOME) { $env:VARYS_HOME } else { Join-Path $userHome '.varys' }
  $app = Join-Path $varysHome 'app'
  # The name Varys is published under on npm; the command it installs is still `varys`.
  $npmPackage = '@janykoulen/varys'
  # npm puts a global package in <prefix>\node_modules on Windows, in <prefix>/lib/node_modules
  # elsewhere.
  $modules = if ($onWindows) {
    Join-Path $app 'node_modules'
  } else {
    [IO.Path]::Combine($app, 'lib', 'node_modules')
  }
  $package = Join-Path $modules ($npmPackage -replace '/', [IO.Path]::DirectorySeparatorChar)
  $main = [IO.Path]::Combine($package, 'dist', 'cli', 'main.js')
  $privateNode = Join-Path $varysHome 'node'
  $binDir = [IO.Path]::Combine($userHome, '.local', 'bin')
  if ($env:VARYS_BIN_DIR) { $binDir = $env:VARYS_BIN_DIR }
  $nodeMirror = 'https://nodejs.org/dist'
  if ($env:VARYS_NODE_MIRROR) { $nodeMirror = $env:VARYS_NODE_MIRROR.TrimEnd('/') }
  $runSetup = -not ($NoSetup -or $env:VARYS_NO_SETUP -eq '1')
  $modifyPath = -not ($NoModifyPath -or $env:VARYS_NO_MODIFY_PATH -eq '1')
  # The oldest Node Varys runs on, and the one it downloads when there is none.
  $nodeNeeded = 22
  $nodeDownloaded = 24
  # The repository the npm package must come from, so a package of that name published by someone
  # else is never installed.
  $repository = 'github.com/JanyKoulen/Varys'
  # Marks what this script writes outside ~\.varys, so `varys uninstall` knows it is Varys's.
  $marker = 'Varys installer'

  function Say([string]$line) { Write-Host $line }
  function Ticked([string]$line) { Write-Host "  $([char]0x2713) $line" }
  # A path as the user would write it, ~\.varys rather than C:\Users\them\.varys.
  function Short([string]$path) {
    if ($path.StartsWith($userHome + [IO.Path]::DirectorySeparatorChar, 'OrdinalIgnoreCase')) {
      return '~' + $path.Substring($userHome.Length)
    }
    $path
  }

  # Runs a program and gives back what it printed, with what it said on stderr left out. Windows
  # PowerShell turns a program's stderr into errors, which 'Stop' would end the script on.
  function Quietly([string]$program, [string[]]$arguments) {
    $ErrorActionPreference = 'Continue'
    $out = & $program @arguments 2>$null
    [pscustomobject]@{ Code = $LASTEXITCODE; Text = ($out | Out-String).Trim() }
  }

  # Downloads $url to the file $to over https, and never from an address a redirect gave over
  # plain http. A file:// address is copied, for tests.
  function Download([string]$url, [string]$to) {
    $uri = [Uri]$url
    if ($uri.IsFile) { Copy-Item -LiteralPath $uri.LocalPath -Destination $to; return }
    if ($uri.Scheme -ne 'https') { throw "$url isn't an https address" }
    # nodejs.org takes TLS 1.2 or newer, which older .NET Framework doesn't offer by itself.
    [Net.ServicePointManager]::SecurityProtocol =
      [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $response = Invoke-WebRequest -Uri $uri -OutFile $to -PassThru -UseBasicParsing
    # Windows PowerShell answers with the address the file came from, PowerShell 7 with the request.
    $base = $response.BaseResponse
    $final = if ($base.PSObject.Properties['ResponseUri']) {
      $base.ResponseUri
    } else {
      $base.RequestMessage.RequestUri
    }
    if ($final.Scheme -ne 'https') {
      Remove-Item -LiteralPath $to -Force
      throw "$url was sent on to $final, which isn't https"
    }
  }

  # npm for the Node $node: the npm beside it, run by that Node itself, so neither npm.ps1, which
  # PowerShell's script policy may refuse, nor another Node is ever in the way. Otherwise the npm
  # on the PATH.
  # Not Get-FileHash: Windows PowerShell started from PowerShell 7 (as install.cmd is from a
  # PowerShell 7 terminal) inherits its module path and can't load that command.
  function Get-Sha256([string]$path) {
    $stream = [IO.File]::OpenRead($path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
      return [BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', ''
    } finally {
      $sha.Dispose()
      $stream.Dispose()
    }
  }

  function Find-Npm([string]$node) {
    $cli = [IO.Path]::Combine((Split-Path $node), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (Test-Path -LiteralPath $cli -PathType Leaf) { return @($node, $cli) }
    $onPath = Get-Command -Name 'npm.cmd', 'npm' -CommandType Application -ErrorAction Ignore |
      Select-Object -First 1
    if ($onPath) { return @($onPath.Source) }
  }

  # Runs npm, with what it prints on stdout left out; what goes wrong it prints on stderr.
  function Npm {
    $program, $first = $found.Npm
    & $program @($first | Where-Object { $_ }) @args | Out-Null
    $LASTEXITCODE
  }

  # Sets $found.Node and $found.Npm to a Node.js that runs Varys: the one downloaded for Varys
  # before, the one on the PATH, or a new download.
  function Find-Node {
    $candidates = @(Join-Path $privateNode 'node.exe')
    $onPath = Get-Command -Name node -CommandType Application -ErrorAction Ignore |
      Select-Object -First 1
    if ($onPath) { $candidates += $onPath.Source }
    foreach ($candidate in $candidates) {
      if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
      $facts = Quietly $candidate @('-p', '[process.versions.node,process.arch].join()')
      if ($facts.Code -ne 0) { continue }
      $version, $arch = $facts.Text -split ','
      if ([int]($version -split '\.')[0] -lt $nodeNeeded) { continue }
      # The voice's native parts are built for x64 Windows; an Arm PC runs x64 Node as well.
      if ($onWindows -and $arch -ne 'x64') { continue }
      $npm = @(Find-Npm $candidate)
      if (-not $npm) { continue }
      $found.Node = $candidate
      $found.Npm = $npm
      Ticked "Node $version ($(Short $candidate))"
      return
    }
    Get-Node
  }

  function Get-Node {
    if (-not [Environment]::Is64BitOperatingSystem) {
      throw "Varys needs 64-bit Windows: nodejs.org has no Node $nodeDownloaded for 32-bit Windows."
    }
    Say "  Downloading Node $nodeDownloaded for Varys, as Node $nodeNeeded or newer isn't here..."
    $work = New-Folder
    try {
      $folder = "$nodeMirror/latest-v$nodeDownloaded.x"
      try {
        Download "$folder/SHASUMS256.txt" (Join-Path $work 'SHASUMS256.txt')
      } catch {
        throw "couldn't reach $nodeMirror to download Node: $($_.Exception.Message)"
      }
      $line = Get-Content -LiteralPath (Join-Path $work 'SHASUMS256.txt') |
        Where-Object { $_ -match '^[0-9a-f]{64}\s+node-v[0-9.]+-win-x64\.zip$' } |
        Select-Object -First 1
      if (-not $line) { throw "$nodeMirror has no Node $nodeDownloaded for Windows" }
      $sum, $file = $line -split '\s+'
      $zip = Join-Path $work $file
      try {
        Download "$folder/$file" $zip
      } catch {
        throw "couldn't download $folder/${file}: $($_.Exception.Message)"
      }
      if ((Get-Sha256 $zip) -ne $sum) {
        throw "the Node download doesn't match its published checksum, so it wasn't used"
      }
      $unpacked = Join-Path $work 'unpacked'
      # Windows' own tar unpacks a zip in seconds, where Expand-Archive takes minutes.
      $tar = [IO.Path]::Combine([string]$env:SystemRoot, 'System32', 'tar.exe')
      New-Item -ItemType Directory -Path $unpacked | Out-Null
      if ($env:SystemRoot -and (Test-Path -LiteralPath $tar)) {
        & $tar -xf $zip -C $unpacked
        if ($LASTEXITCODE -ne 0) { throw "couldn't unpack $file" }
      } else {
        Expand-Archive -LiteralPath $zip -DestinationPath $unpacked
      }
      $inside = Join-Path $unpacked ([IO.Path]::GetFileNameWithoutExtension($file))
      if (Test-Path -LiteralPath $privateNode) {
        Remove-Item -LiteralPath $privateNode -Recurse -Force
      }
      New-Item -ItemType Directory -Path $varysHome -Force | Out-Null
      Move-Item -LiteralPath $inside -Destination $privateNode
    } finally {
      Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
    $found.Node = Join-Path $privateNode 'node.exe'
    $found.Npm = @(Find-Npm $found.Node)
    $version = (Quietly $found.Node @('-v')).Text.TrimStart('v')
    Ticked "Node $version, only for Varys, in $(Short $privateNode)"
  }

  function New-Folder {
    $folder = Join-Path ([IO.Path]::GetTempPath()) "varys-$([Guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $folder | Out-Null
    $folder
  }

  # Stops unless the npm package says it comes from this project's repository, so a package of that
  # name from somewhere else, such as another registry, is never installed. A package says that of
  # itself, so this keeps out a package that is plainly another project's, not one that pretends.
  function Assert-Published {
    $program, $first = $found.Npm
    $view = @($first | Where-Object { $_ }) + @('view', $npmPackage, 'repository.url')
    $where = (Quietly $program $view).Text
    if ($where.Contains($repository)) { return }
    $fromCopy = "install it from a copy: download https://$repository as a zip (Code, then " +
      'Download ZIP), unpack it, and double-click install.cmd in the Varys folder it makes.'
    if (-not $where) {
      throw "couldn't find Varys on npm. Check the internet connection and run this again, or $fromCopy"
    }
    throw "npm's package called $npmPackage isn't Varys from $repository, so nothing was installed. Instead, $fromCopy"
  }

  # Whether the folder $folder is a copy of Varys's repository: its source, not a built package.
  function Test-Source([string]$folder) {
    (Test-Path -LiteralPath ([IO.Path]::Combine($folder, 'src', 'cli', 'main.ts'))) -and
    (Test-Path -LiteralPath (Join-Path $folder 'package-lock.json')) -and
    (Select-String -LiteralPath (Join-Path $folder 'package.json') -SimpleMatch -Quiet `
        -Pattern "`"name`": `"$npmPackage`"")
  }

  # The copy of the repository this script was run from; nothing when it came from irm, or from an
  # installed copy of Varys, which has no source.
  function Get-OwnCopy {
    if ($asFile -and $PSScriptRoot -and (Test-Source $PSScriptRoot)) { return $PSScriptRoot }
    ''
  }

  # Builds the copy $From with its own locked dependencies, then packs it as npm would publish it,
  # so what is installed is a copy of its own and the folder can change without breaking it.
  function Build-Copy([string]$source, [string]$packed) {
    Say "  Building Varys in $(Short $source)..."
    Push-Location -LiteralPath $source
    try {
      $built = (Npm ci --no-fund --no-audit --loglevel=error) -eq 0 -and
        (Npm pack --ignore-scripts --pack-destination $packed --loglevel=error) -eq 0
    } finally {
      Pop-Location
    }
    if (-not $built) {
      throw "couldn't build Varys in $(Short $source); what npm printed above says why"
    }
    $tarball = Get-ChildItem -LiteralPath $packed -Filter '*.tgz' | Select-Object -First 1
    if (-not $tarball) { throw "npm made no package of Varys in $(Short $source)" }
    $tarball.FullName
  }

  # Varys's native parts ship for every system; only this computer's are kept, which saves about
  # 200 MB. Nothing goes when the layout isn't the one expected.
  function Remove-OtherBinaries {
    if (-not $onWindows) { return }
    # A folder installs as a link to itself, and its own files stay as they are.
    if ((Get-Item -LiteralPath $package -Force).LinkType) { return }
    $binaries = [IO.Path]::Combine($package, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6')
    $own = [IO.Path]::Combine($binaries, 'win32', 'x64')
    if (-not (Test-Path -LiteralPath $own)) { return }
    Get-ChildItem -LiteralPath (Join-Path $binaries 'win32') -Directory |
      Where-Object { $_.Name -ne 'x64' } | Remove-Item -Recurse -Force
    Get-ChildItem -LiteralPath $binaries -Directory |
      Where-Object { $_.Name -ne 'win32' } | Remove-Item -Recurse -Force
  }

  function Install-Varys([string]$from) {
    $source = $from
    # A file named by a relative path: npm runs elsewhere, so it gets the full path.
    if ($source -and (Test-Path -LiteralPath $source)) {
      $source = (Resolve-Path -LiteralPath $source).ProviderPath
    }
    if (-not $source) { $source = Get-OwnCopy }
    if (-not $source) {
      Assert-Published
      $source = $npmPackage
    }
    $shown = Short $source
    $packed = ''
    try {
      # A folder of that name here doesn't stand in for the package from npm.
      $folder = [IO.Path]::IsPathRooted($source) -and
        (Test-Path -LiteralPath $source -PathType Container)
      if ($folder -and (Test-Source $source)) {
        $packed = New-Folder
        $source = Build-Copy $source $packed
      } else {
        Say "  Installing Varys from $shown..."
      }
      New-Item -ItemType Directory -Path $app -Force | Out-Null
      # Older installers put Varys here under the name varys, whose `varys` would stand in the way.
      if (Test-Path -LiteralPath (Join-Path $modules 'varys')) {
        $program, $first = $found.Npm
        $old = @($first | Where-Object { $_ }) + @('uninstall', '--global', '--prefix', $app, 'varys')
        Quietly $program $old | Out-Null
      }
      $code = Npm install --global --prefix $app --no-fund --no-audit --loglevel=error $source
      if ($code -ne 0) {
        throw "npm couldn't install Varys; what it printed above says why"
      }
    } finally {
      if ($packed) { Remove-Item -LiteralPath $packed -Recurse -Force -ErrorAction Ignore }
    }
    if (-not (Test-Path -LiteralPath $main)) { throw "$shown doesn't hold a built Varys" }
    Remove-OtherBinaries
    $manifest = Join-Path $package 'package.json'
    $version = (Quietly $found.Node @('-p', 'require(process.argv[1]).version', $manifest)).Text
    Ticked "Varys $version in $(Short $app)"
  }

  # A path for a .cmd file: under the user's folder it is written with %USERPROFILE%, so the file
  # stays plain ASCII, which cmd reads the same in every code page.
  function CmdPath([string]$path) {
    if ($onWindows -and $path.StartsWith($userHome + '\', 'OrdinalIgnoreCase')) {
      return '%USERPROFILE%' + $path.Substring($userHome.Length)
    }
    $path
  }

  # A path for a sh script, quoted, with forward slashes, which Git Bash takes on Windows too.
  function ShPath([string]$path) {
    "'" + (($path -replace '\\', '/') -replace "'", "'\''") + "'"
  }

  function Write-Text([string]$path, [string]$text, [Text.Encoding]$encoding) {
    [IO.File]::WriteAllBytes($path, $encoding.GetBytes($text))
  }

  # The `varys` command: varys.cmd for PowerShell and Command Prompt, and a varys script beside it
  # for Git Bash, where agents such as Claude Code run their commands. Both run Varys on the Node
  # downloaded for it, or on the Node on the PATH when there is none.
  function Add-Command {
    $cmd = Join-Path $binDir 'varys.cmd'
    $sh = Join-Path $binDir 'varys'
    foreach ($launcher in @($cmd, $sh)) {
      if ((Test-Path -LiteralPath $launcher) -and
        -not (Select-String -LiteralPath $launcher -Pattern $marker -SimpleMatch -Quiet)) {
        throw "$launcher is already there and isn't the installer's. Move it away and run this again."
      }
    }
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null
    $nodeExe = Join-Path $privateNode 'node.exe'
    $cmdLines = @(
      '@echo off',
      "rem Made by the ${marker}: runs Varys from $(CmdPath $app).",
      'setlocal',
      "set `"node=$(CmdPath $nodeExe)`"",
      'if not exist "%node%" set "node=node"',
      "`"%node%`" `"$(CmdPath $main)`" %*"
    )
    # The console's code page is the one cmd reads a .cmd file in.
    Write-Text $cmd (($cmdLines -join "`r`n") + "`r`n") ([Console]::OutputEncoding)
    $shLines = @(
      '#!/bin/sh',
      "# Made by the ${marker}: runs Varys from $(ShPath $app).",
      "node=$(ShPath $nodeExe)",
      '[ -f "$node" ] || node=node',
      "exec `"`$node`" $(ShPath $main) `"`$@`""
    )
    $utf8 = New-Object Text.UTF8Encoding $false
    Write-Text $sh (($shLines -join "`n") + "`n") $utf8
    # Varys's hooks and the plugin's command find this Node by it.
    Write-Text (Join-Path $varysHome 'node-path') "$($found.Node)`n" $utf8
    Ticked "The varys command, in $(Short $binDir)"
  }

  function Same-Folder([string]$a, [string]$b) {
    $a.TrimEnd('\', '/') -eq $b.TrimEnd('\', '/')
  }

  # Tells programs that are running, Explorer first, that the user's PATH changed, so the
  # terminals they open from now on find the varys command.
  function Send-EnvironmentChanged {
    if (-not ('VarysInstaller.Environment' -as [type])) {
      Add-Type -Namespace VarysInstaller -Name Environment -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr wParam,
  string lParam, uint flags, uint timeout, out UIntPtr result);
'@
    }
    $result = [UIntPtr]::Zero
    # HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG, at most 5 seconds.
    [void][VarysInstaller.Environment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero,
      'Environment', 2, 5000, [ref]$result)
  }

  # Puts the command's folder on the user's PATH, kept in the registry, and on this window's.
  # Returns whether other terminals need opening again to find it.
  function Add-ToPath {
    $here = @($env:PATH -split $separator | Where-Object { $_ -and (Same-Folder $_ $binDir) })
    $command = Short (Join-Path $binDir $(if ($onWindows) { 'varys.cmd' } else { 'varys' }))
    $missing = "  $(Short $binDir) isn't on your PATH: add it, or run Varys as $command"
    if (-not $onWindows) {
      # Only Windows keeps a user's PATH in the registry; install.sh is the installer elsewhere.
      if (-not $here) { Say $missing }
      return $false
    }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
      # As written, so %USERPROFILE% and the like stay as they are.
      $written = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
      $known = @($written -split ';' | Where-Object {
          $_ -and (Same-Folder ([Environment]::ExpandEnvironmentVariables($_)) $binDir)
        })
      if (-not $known) {
        if (-not $modifyPath) {
          Say $missing
          return $false
        }
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        if ($written) { $kind = $key.GetValueKind('Path') }
        $folders = @($written.TrimEnd(';')) + $binDir | Where-Object { $_ }
        $key.SetValue('Path', ($folders -join ';'), $kind)
        try {
          Send-EnvironmentChanged
        } catch {
          # Then only a new sign-in shows the PATH to programs started from the desktop.
          Say '  Sign out of Windows and in again, so every new terminal finds the varys command.'
        }
      }
      if (-not $here) { $env:PATH = "$env:PATH;$binDir" }
      if ($known) { return $false }
      Ticked "$(Short $binDir) on your PATH"
      $true
    } finally {
      $key.Close()
    }
  }

  # Whether a person is at this console to answer setup's questions.
  function Test-AtTerminal {
    [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and
      -not [Console]::IsOutputRedirected
  }

  if ($Help) {
    Say @'
Installs Varys for you alone, with no admin rights, then starts its setup.
Run in a copy of Varys's repository, it installs that copy.

Options:
  -From <package>   install this instead: a copy of Varys, a .tgz from `npm pack`,
                    or any other name npm installs
  -NoSetup          stop once installed, without starting `varys setup`
  -NoModifyPath     don't add ~\.local\bin to your PATH
  -Help             show this

The same as variables: VARYS_FROM, VARYS_NO_SETUP=1, VARYS_NO_MODIFY_PATH=1.
VARYS_HOME moves ~\.varys, VARYS_BIN_DIR moves ~\.local\bin, and VARYS_NODE_MIRROR
is where Node is downloaded from.
'@
    return
  }

  # The Node and npm that install Varys, found by Find-Node.
  $found = @{ Node = ''; Npm = @() }
  # npm and the packages' install scripts run on the chosen Node; the user's own PowerShell gets
  # back its environment as it was, with only the varys command's folder added.
  $saved = @{}
  foreach ($name in 'PATH', 'npm_config_update_notifier', 'ONNXRUNTIME_NODE_INSTALL') {
    $saved[$name] = [Environment]::GetEnvironmentVariable($name)
  }
  try {
    Say 'Installing Varys'
    Find-Node
    $env:PATH = (Split-Path $found.Node) + $separator + $env:PATH
    # Neither npm nor an npm the build starts stops to say that a newer npm is out.
    $env:npm_config_update_notifier = 'false'
    # onnxruntime-node would download GPU libraries that Varys never uses.
    $env:ONNXRUNTIME_NODE_INSTALL = 'skip'
    Install-Varys $From
    Add-Command
  } finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
  }
  $pathChanged = Add-ToPath

  Say ''
  if ((Test-Path -LiteralPath (Join-Path $varysHome 'config.json')) -and
    -not (Test-Path -LiteralPath (Join-Path $varysHome 'setup-unfinished'))) {
    # Set up before: this run updated Varys, and setup's answers stand.
    Say 'Varys is up to date, and your settings are as they were.'
  } elseif ($runSetup -and (Test-AtTerminal)) {
    Say 'Varys is installed. Now its setup.'
    Say ''
    & $found.Node $main setup
    if ($asFile) { exit $LASTEXITCODE }
    return
  } else {
    Say 'Varys is installed. To finish, run this in a terminal: varys setup'
    Say ('Setup connects your agents, picks Varys''s voice and checks your microphone, ' +
      'so it needs you there.')
  }
  if ($pathChanged) {
    Say 'Terminals that were open before this one need opening again to find the varys command.'
  }
}
} catch {
  Write-Host "varys install: $($_.Exception.Message)" -ForegroundColor Red
  if ($asFile) { exit 1 }
}
