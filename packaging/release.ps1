param([string]$Notes = '')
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
$latest = Join-Path $dist 'latest.json'
if (Test-Path $upd) { Remove-Item $upd -Force }
$temp = Join-Path $env:TEMP ("forge-update-" + [guid]::NewGuid())
New-Item -ItemType Directory "$temp\web" | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
try {
  foreach ($mod in 'agents','council','dispatcher','document','launch','limits','media','runtime','reader','reader-worker','server','speech-model','speech-worker','speech','team','telegram') {
    Copy-Item "$mod.mjs" $temp
  }
  Copy-Item login.mjs,package.json,package-lock.json,start.bat,stop.bat,telegram-setup.bat,telegram-start.bat,telegram-stop.bat,login.bat,Forge.exe $temp
  Copy-Item packaging\README.md "$temp\README.md"
  Copy-Item packaging\check.mjs "$temp\check.mjs"
  Copy-Item packaging\update.ps1 "$temp\update.ps1"
  Set-Content "$temp\voice.bat" @('@echo off','cd /d "%~dp0"',('node\node.exe speech-model.mjs'),'if errorlevel 1 pause') -Encoding ascii
  Copy-Item web\dispatcher.js,web\file-link.js,web\index.html,web\style.css,web\ui.js,web\voice.js,web\reader.js "$temp\web"
  [IO.Compression.ZipFile]::CreateFromDirectory($temp, $upd)
} finally {
  if (Test-Path $temp) { Remove-Item -LiteralPath $temp -Recurse -Force }
}
$sha = (Get-FileHash $upd).Hash.ToLower()
$url = "https://github.com/$repo/releases/download/v$version/$name-update.zip"
if (!$Notes) { $Notes = "Forge $version" }
$manifest = @{ version = $version; url = $url; sha256 = $sha; notes = $Notes; installer = $false } | ConvertTo-Json -Compress
[IO.File]::WriteAllText($latest, $manifest, (New-Object Text.UTF8Encoding($false)))
Write-Host "Update zip: $upd"
Write-Host "SHA256: $sha"
$tag = "v$version"
$files = @($setup, "$setup.sha256", (Join-Path $dist 'README.md'), $upd, $latest)
$ErrorActionPreference = 'Continue'
& gh release view $tag --repo $repo *> $null
$exists = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if ($exists) { throw "Release $tag already exists. Bump the version in package.json." }
& gh release create $tag @files --repo $repo --title "Forge $version" --notes $Notes
if ($LASTEXITCODE) { throw 'GitHub upload failed' }
Write-Host "Released $tag"
