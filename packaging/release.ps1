param([string]$Notes = '', [switch]$BuildOnly)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot)
$repo = 'zhiro4elovek/PAEBStudioForge'
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File packaging\build.ps1
if ($LASTEXITCODE) { throw 'Build failed' }
$dist = (Resolve-Path dist).Path
$name = "Forge-$version-win-x64"
$setup = Join-Path $dist "$name-Setup.exe"
$upd = Join-Path $dist "$name-update.zip"
$linName = "Forge-$version-linux-x64"
$linUpd = Join-Path $dist "$linName-update.tar.gz"
$linSetup = Join-Path $dist "$linName-Setup.tar.gz"
$latest = Join-Path $dist 'latest.json'
foreach ($old in @($upd, $linUpd, $linSetup, "$linSetup.sha256")) {
  if (Test-Path $old) { Remove-Item $old -Force }
}
$mods = 'agents','council','dispatcher','document','history','launch','limits','media','paths','runtime','reader','reader-worker','server','speech-model','speech-worker','speech','team','telegram'
$temp = Join-Path $env:TEMP ("forge-update-" + [guid]::NewGuid())
$linTemp = Join-Path $env:TEMP ("forge-linux-update-" + [guid]::NewGuid())
$setupTemp = Join-Path $env:TEMP ("forge-linux-setup-" + [guid]::NewGuid())
New-Item -ItemType Directory "$temp\web" | Out-Null
New-Item -ItemType Directory "$linTemp\web","$linTemp\bin" | Out-Null
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
  foreach ($mod in $mods) {
    Copy-Item "$mod.mjs" $temp
    Copy-Item "$mod.mjs" $linTemp
  }
  Copy-Item login.mjs,package.json,package-lock.json,start.bat,stop.bat,telegram-setup.bat,telegram-start.bat,telegram-stop.bat,login.bat,Forge.exe $temp
  Copy-Item packaging\README.md "$temp\README.md"
  Copy-Item packaging\check.mjs "$temp\check.mjs"
  Copy-Item packaging\update.ps1 "$temp\update.ps1"
  Set-Content "$temp\voice.bat" @('@echo off','cd /d "%~dp0"',('node\node.exe speech-model.mjs'),'if errorlevel 1 pause') -Encoding ascii
  Copy-Item web\dispatcher.js,web\file-link.js,web\index.html,web\style.css,web\ui.js,web\voice.js,web\reader.js "$temp\web"
  [IO.Compression.ZipFile]::CreateFromDirectory($temp, $upd)

  Copy-Item login.mjs,package.json,package-lock.json "$linTemp"
  Copy-Item packaging\check.mjs "$linTemp\check.mjs"
  Copy-Item packaging\linux\update.sh "$linTemp\update.sh"
  Copy-Item packaging\linux\forge.sh "$linTemp\bin\forge"
  Copy-Item packaging\README-linux.md "$linTemp\README.md"
  Copy-Item web\dispatcher.js,web\file-link.js,web\index.html,web\style.css,web\ui.js,web\voice.js,web\reader.js "$linTemp\web"
  Push-Location $linTemp
  try {
    & $tar -czf $linUpd .
    if ($LASTEXITCODE) { throw 'Linux update archive failed' }
  } finally { Pop-Location }

  $setupDir = Join-Path $setupTemp "Forge-$version-linux-x64-Setup"
  New-Item -ItemType Directory "$setupDir\payload\tools" | Out-Null
  Copy-Item packaging\linux\install.sh "$setupDir\install.sh"
  Copy-Item "$linTemp\*" "$setupDir\payload" -Recurse
  Copy-Item packaging\tools-linux\package.json,packaging\tools-linux\package-lock.json "$setupDir\payload\tools"
  Push-Location $setupTemp
  try {
    & $tar -czf $linSetup "Forge-$version-linux-x64-Setup"
    if ($LASTEXITCODE) { throw 'Linux setup archive failed' }
  } finally { Pop-Location }
} finally {
  foreach ($dir in @($temp, $linTemp, $setupTemp)) {
    if ($dir -and (Test-Path $dir)) { Remove-Item -LiteralPath $dir -Recurse -Force }
  }
}
$sha = (Get-FileHash $upd).Hash.ToLower()
$linSha = (Get-FileHash $linUpd).Hash.ToLower()
$linSetupSha = (Get-FileHash $linSetup).Hash.ToLower()
Set-Content "$linSetup.sha256" "$linSetupSha  $(Split-Path $linSetup -Leaf)" -Encoding ascii
$url = "https://github.com/$repo/releases/download/v$version/$name-update.zip"
$linUrl = "https://github.com/$repo/releases/download/v$version/$linName-update.tar.gz"
if (!$Notes) { $Notes = "Forge $version" }
$manifest = [ordered]@{
  version = $version
  url = $url
  sha256 = $sha
  notes = $Notes
  installer = $false
  linux = [ordered]@{ url = $linUrl; sha256 = $linSha; installer = $false }
} | ConvertTo-Json -Depth 4 -Compress
[IO.File]::WriteAllText($latest, $manifest, (New-Object Text.UTF8Encoding($false)))
Write-Host "Update zip: $upd"
Write-Host "SHA256: $sha"
Write-Host "Linux update: $linUpd"
Write-Host "Linux SHA256: $linSha"
if ($BuildOnly) {
  Write-Host "BuildOnly: release is not published."
  exit 0
}
$tag = "v$version"
$files = @($setup, "$setup.sha256", (Join-Path $dist 'README.md'), $upd, $latest, $linSetup, "$linSetup.sha256", $linUpd, (Join-Path (Split-Path $PSScriptRoot) 'packaging\README-linux.md'))
$ErrorActionPreference = 'Continue'
& gh release view $tag --repo $repo *> $null
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if ($exists) { throw "Release $tag already exists. Bump the version in package.json." }
& gh release create $tag @files --repo $repo --title "Forge $version" --notes $Notes
if ($LASTEXITCODE) { throw 'GitHub upload failed' }
Write-Host "Released $tag"
