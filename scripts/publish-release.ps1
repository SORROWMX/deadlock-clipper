$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
$repo = 'SORROWMX/deadlock-clipper'
$head = git rev-parse HEAD
if ($LASTEXITCODE -or !$head) { throw 'Cannot determine HEAD' }
$changes = git status --porcelain
if ($LASTEXITCODE -or $changes) { throw 'Commit changes before publishing' }
$remote = gh api "repos/$repo/commits/main" --jq .sha
if ($LASTEXITCODE -or $remote -ne $head) { throw 'Push HEAD to main before publishing' }
$secure = Get-Content (Join-Path $env:LOCALAPPDATA 'DeadlockClipper\release-signing.dpapi') -Raw | ConvertTo-SecureString
$env:PATH = "$PWD\bin;$env:PATH"
$stage = Join-Path $PWD ('dist\release-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $stage | Out-Null
git archive --format=zip -o "$stage\source.zip" HEAD
if ($LASTEXITCODE) { throw 'Cannot export source' }
Expand-Archive "$stage\source.zip" "$stage\source"
Push-Location "$stage\source"
try {
    $tag = node scripts/prepare-release.mjs $head
    if ($LASTEXITCODE) { throw 'Cannot prepare release' }
    if ($tag -notmatch '^v\d+\.\d+\.\d+$') { Write-Host $tag; return }
    & .\scripts\build-portable.ps1 -Lite
    Expand-Archive dist\DeadlockClipper-lite.zip "$stage\package"
    Push-Location "$stage\package"
    try {
        node --check public/app.js
        if ($LASTEXITCODE) { throw 'Frontend check failed' }
        node --test
        if ($LASTEXITCODE) { throw 'Tests failed' }
    } finally { Pop-Location }
    try {
        $env:CLIPPER_RELEASE_KEY = ([System.Net.NetworkCredential]::new('', $secure)).Password
        node scripts/sign-release.mjs $tag
        if ($LASTEXITCODE) { throw 'Signing failed' }
    } finally { Remove-Item Env:CLIPPER_RELEASE_KEY -ErrorAction SilentlyContinue }
    gh release create $tag dist/DeadlockClipper-lite.zip dist/update.json --repo $repo --target $head --title "Deadlock Clipper $tag" --notes-file RELEASE.md
    if ($LASTEXITCODE) { throw 'Publication failed' }
    Copy-Item dist/DeadlockClipper-lite.zip,dist/update.json -Destination "$stage\.." -Force
} finally { Pop-Location }
