# Bodian reporter installer for Windows.
# Fetched from the reporter's own GitHub release, never from the street:
#   powershell -NoProfile -Command "& ([scriptblock]::Create((irm https://github.com/LeoBodian/bodian-reporter/releases/latest/download/install.ps1))) 'https://<street>'"
# The street is the one argument; the rest was signed with the release. One function, called last, so a cut-off run does nothing.
param([string]$Street)

function Get-NodeMajor {
  $found = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
  if (-not $found) { return 0 }
  try {
    $shown = & node --version 2>$null
    if ($shown -match '^v(\d+)\.') { return [int]$Matches[1] }
  } catch { }
  return 0
}

# One value as a single-quoted argument in a command printed back for a person to copy. An apostrophe inside such a
# string is written twice, so a name holding one (or a space, or a $) copies back as the same single argument.
function Quote-Single {
  param([string]$Value)
  return "'" + ([string]$Value).Replace("'", "''") + "'"
}

# The typed answer is the first three groups of the main fingerprint or the whole main fingerprint, with spaces allowed
# anywhere. The first three groups typed must match both the value baked into this script and the main line this copy
# prints; any further groups typed must match the main fingerprint group for group.
function Test-FingerprintAnswer {
  param([string]$Typed, [string]$Main, [string]$Printed)
  if (-not $Typed) { return $false }
  if ($Main.Length -lt 14 -or $Printed.Length -lt 14) { return $false }
  # A base64url group may itself hold a dash, so compare by position, never by splitting the line on dashes.
  $mainFirst3 = $Main.Substring(0, 14)
  if ($mainFirst3 -cne $Printed.Substring(0, 14)) { return $false }
  if ($Typed.Length -eq 14) { return ($Typed -ceq $mainFirst3) }
  if ($Typed.Length -lt 15 -or $Typed.Length -gt $Main.Length) { return $false }
  # More than three groups must stop at the end of a group, not in the middle of one. Each group adds five printed
  # characters after the first four, so whole-group lengths are 14, 19, 24 ... 49.
  if ((($Typed.Length + 1) % 5) -ne 0) { return $false }
  return ($Typed -ceq $Main.Substring(0, $Typed.Length))
}

# The name is shown to everyone who can see the floors, so say that first. A quote or a backslash is removed, not escaped;
# the street does its own cut to 30 characters.
function Connect-BodianReporter {
  param([string]$Target, [string]$Street, [ref]$Finished)

  $Finished.Value = $false
  Write-Host "Everyone who can see your floors will see this name."
  $name = (([string](Read-Host "Name this PC on the street (Enter for $env:COMPUTERNAME)")) -replace '["\\]', '').Trim()

  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Push-Location -LiteralPath $Target
  try {
    if ($name) { & node reporter.js connect $Street --name $name } else { & node reporter.js connect $Street }
    if ($LASTEXITCODE -ne 0) {
      Write-Host "The reporter could not connect. Nothing else was changed."
      $retry = 'cd "' + $Target + '"; node reporter.js connect ' + (Quote-Single $Street)
      if ($name) { $retry += ' --name ' + (Quote-Single $name) }
      Write-Host "To try again, in the install folder: $retry"
      return
    }
    & node reporter.js allow
    if ($LASTEXITCODE -ne 0) {
      Write-Host "The allow step did not finish. To run it again, in ${Target}: node reporter.js allow"
      return
    }
    $Finished.Value = $true
  } finally {
    Pop-Location
    $ErrorActionPreference = $saved
  }
}

function Install-BodianReporter {
  param([string]$Street)

  $ErrorActionPreference = 'Stop'

  # The release fills these in. They sit in single quotes so a checked value can never break out of the string.
  $version = '__BODIAN_VERSION__'
  $zipSha256 = '__BODIAN_ZIP_SHA256__'
  $fpMain = '__BODIAN_FP_MAIN__'
  $fpBackup = '__BODIAN_FP_BACKUP__'

  # The street is the script's one argument, and only an https address is a street. Lower-case it first.
  $street = ([string]$Street).Trim().ToLowerInvariant()
  if ($street -notmatch '^https://[a-z0-9.-]+(:[0-9]{1,5})?$') {
    Write-Host "Say the street's address as one argument, like 'https://street.example'. Nothing was installed."
    return
  }

  Write-Host "This installs the Bodian reporter on this PC and connects it to $street."
  Write-Host "It downloads one release zip from GitHub and checks its SHA-256."

  # 1. Node.js 22 or newer, offered from winget when it is missing.
  if ((Get-NodeMajor) -lt 22) {
    $answer = Read-Host "Node.js 22 or newer is needed. Install Node.js LTS with winget? [y/N]"
    if ($answer -match '^(?i)y') {
      try { & winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements } catch { Write-Host "winget could not install Node.js." }
      # A program started before the install does not see the new Path, so read it afresh from Windows.
      $env:Path = @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User')) -join ';'
    }
    if ((Get-NodeMajor) -lt 22) {
      Write-Host "Node.js 22 or newer is still missing. Install it from https://nodejs.org/ and run this line again."
      return
    }
  }

  # 2. One folder per user; an existing reporter is updated, never stacked.
  $target = Join-Path $env:USERPROFILE 'bodian-reporter'
  if (Test-Path -LiteralPath (Join-Path $target 'reporter.js')) {
    # Whether this PC is already connected is a fact about this user's own settings, not a question for the street:
    # the saved address is this street's and a key is saved. A key for another hub does not count. Never printed.
    $token = [Environment]::GetEnvironmentVariable('BODIAN_HUB_TOKEN', 'User')
    $savedUrl = ([string][Environment]::GetEnvironmentVariable('BODIAN_HUB_URL', 'User')).Trim().TrimEnd('/').ToLower()
    if (([string]$token).Trim() -and $savedUrl -eq $street) {
      Write-Host "The reporter is already installed in $target and is connected."
      Write-Host "To update it, run: cd `"$target`"; node reporter.js update"
      return
    }
    $answer = Read-Host "Connect this PC to $street now? [y/N]"
    if ($answer -notmatch '^(?i)y') {
      Write-Host ('The reporter is already installed but not connected. To connect it: cd "' + $target + '"; node reporter.js connect ' + (Quote-Single $street))
      return
    }
    $connected = $false; Connect-BodianReporter -Target $target -Street $street -Finished ([ref]$connected)
    if (-not $connected) { return }
    Write-Host ('Done. To start it: cd "' + $target + '"; node reporter.js')
    return
  }
  if (Test-Path -LiteralPath $target) {
    Write-Host "$target already exists and is not a reporter install. Move it away, then run this line again."
    return
  }

  # 3. One download, from the URL built from the version, checked before anything is unpacked. The temp folder goes
  #    away on every path out.
  $temp = Join-Path ([System.IO.Path]::GetTempPath()) ('bodian-reporter-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $temp | Out-Null
  try {
    $zipFile = Join-Path $temp 'bodian-reporter.zip'
    $url = 'https://github.com/LeoBodian/bodian-reporter/releases/download/v' + $version + '/bodian-reporter-' + $version + '.zip'
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      $oldProgress = $ProgressPreference
      $ProgressPreference = 'SilentlyContinue'
      Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $zipFile
    } catch {
      Write-Host "Could not download the reporter release from GitHub."
      return
    } finally {
      $ProgressPreference = $oldProgress
    }

    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zipFile).Hash.ToLower()
    if ($actual -ne $zipSha256.ToLower()) {
      Write-Host "The download did not match the checksum. Nothing was installed."
      return
    }

    Write-Host "Downloaded and checked. Unpacking..."
    try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop } catch { }
    try {
      [IO.Compression.ZipFile]::ExtractToDirectory($zipFile, $temp)
    } catch {
      Write-Host "The release zip could not be opened."
      return
    }
    $unpacked = Join-Path $temp 'bodian-reporter'
    if (-not (Test-Path -LiteralPath (Join-Path $unpacked 'reporter.js'))) {
      Write-Host "The release zip did not contain bodian-reporter\reporter.js."
      return
    }

    # 4. What the files really are, before the pairing code is ever asked for. This asks the copy in the temp folder, so
    #    a stop or a wrong answer leaves nothing in the final folder. The person types the first three groups of the
    #    main fingerprint the owner gave them directly, or the whole of it; it must match both the baked value and the
    #    main line this copy prints. Both full fingerprints must also appear in that output.
    $saved = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location -LiteralPath $unpacked
    try {
      $fingerprint = [string](& node reporter.js fingerprint 2>&1 | Out-String -Width 4096)
      $fpExit = $LASTEXITCODE
    } finally { Pop-Location }
    $ErrorActionPreference = $saved
    if ($fpExit -ne 0) {
      Write-Host "The reporter could not show its fingerprints. Ask the street's owner for the fingerprint, then run this line again. Nothing was installed."
      return
    }

    $mainLine = (($fingerprint -split "\r?\n") | Where-Object { $_ -match '^main:\s*' } | Select-Object -First 1)
    $mainPrinted = if ($mainLine) { ($mainLine -replace '^main:\s*', '').Trim() } else { '' }
    Write-Host ""
    Write-Host "Type the first three groups (or the whole) of the main fingerprint the street's owner gave you (by phone, chat or in person, not from a web page):"
    # Groups read out over the phone may come with spaces instead of dashes: a space between groups counts as a dash.
    $typed = ((([string](Read-Host)).Trim()) -replace '\s*-\s*|\s+', '-')
    $answerMatches = Test-FingerprintAnswer -Typed $typed -Main $fpMain -Printed $mainPrinted
    $bothShown = $fingerprint.Contains($fpMain) -and $fingerprint.Contains($fpBackup)
    if (-not $answerMatches -or -not $bothShown) {
      Write-Host "That did not match the fingerprint this copy carries. Ask the street's owner for the fingerprint, then run this line again. Nothing was installed."
      return
    }

    # 5. Only after the typed groups match is the checked copy moved into its final folder.
    try {
      Move-Item -LiteralPath $unpacked -Destination $target
    } catch {
      Write-Host "Could not move the reporter into $target."
      return
    }
  } finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
  }

  # 6. Name this PC, then the reporter's own connect and allow steps in this same console.
  $connected = $false; Connect-BodianReporter -Target $target -Street $street -Finished ([ref]$connected)
  if (-not $connected) { return }

  # 7. Start with Windows, and start now in a small window, unless the person says no.
  $answer = Read-Host "Start the reporter when you sign in to Windows? [Y/n]"
  $startup = [Environment]::GetFolderPath('Startup')
  $nodePath = (Get-Command node -CommandType Application | Select-Object -First 1).Source
  if ($answer -notmatch '^(?i)n') {
    if ($startup) {
      $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'Bodian reporter.lnk'))
      $shortcut.TargetPath = $nodePath
      $shortcut.Arguments = 'reporter.js'
      $shortcut.WorkingDirectory = $target
      $shortcut.WindowStyle = 7
      $shortcut.Save()
      Write-Host "The reporter will start when you sign in to Windows."
    } else {
      Write-Host "The Windows Startup folder was not found, so it was not set to start by itself."
    }
    Start-Process -FilePath $nodePath -ArgumentList 'reporter.js' -WorkingDirectory $target -WindowStyle Minimized
    Write-Host "It is starting now."
  } else {
    Write-Host ('The reporter will not start by itself. To start it, run: cd "' + $target + '"; node reporter.js')
  }

  # 8. The pairing key is never shown or handled here; the reporter keeps it.
  Write-Host ""
  Write-Host "Done. When the reporter runs, keep its small window open."
  Write-Host ('To stop it, close that window. To start it: cd "' + $target + '"; node reporter.js')
  Write-Host ('To uninstall, delete ' + $target + ', and delete the "Bodian reporter.lnk" shortcut from shell:startup.')
}

Install-BodianReporter -Street $Street
