# Create a WSL2 distro for GodotPod from the official Debian 12 (bookworm-slim) image, without the
# Microsoft Store or `wsl --install`: the image layer is downloaded from Docker Hub (the same
# rootfs `docker export debian:bookworm-slim` gives), checked against its SHA-256 digest and
# imported with `wsl --import`. provision-distro.sh then adds the user and wsl.conf.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File create-distro.ps1 -Name GodotPod [-InstallDir <dir>]
param(
	[Parameter(Mandatory = $true)][string]$Name,
	[string]$InstallDir = ""
)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

function Fail([string]$msg) {
	Write-Output "error: $msg"
	exit 1
}

if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { Fail "distro name may contain only letters, digits, '.', '_' and '-'" }
# Windows PowerShell turns any native stderr line into a fatal error under "Stop" (wsl.exe prints
# networking warnings there), so native commands run with "Continue" in a child scope.
function Invoke-Native([scriptblock]$cmd) {
	$ErrorActionPreference = "Continue"
	& $cmd 2>&1 | ForEach-Object { "$_" -replace "`0", "" }
}
$existing = Invoke-Native { wsl.exe -l -q } | ForEach-Object { $_.Trim() } | Where-Object { $_ }
if ($existing -contains $Name) { Fail "a WSL distro named '$Name' already exists; pick another name or choose it in Setup" }
if (-not $InstallDir) { $InstallDir = Join-Path $env:LOCALAPPDATA "GodotPod\wsl\$Name" }
if ((Test-Path $InstallDir) -and (Get-ChildItem -Force $InstallDir | Select-Object -First 1)) {
	Fail "$InstallDir is not empty"
}
$curl = Join-Path $env:SystemRoot "System32\curl.exe"
if (-not (Test-Path $curl)) { Fail "curl.exe not found in System32" }

function Get-Json([string]$url, [string[]]$headers) {
	$cargs = @("-fsSL", "--retry", "3")
	foreach ($h in $headers) { $cargs += @("-H", $h) }
	$text = & $curl @cargs $url
	if ($LASTEXITCODE -ne 0) { Fail "download failed ($LASTEXITCODE): $url" }
	return ($text -join "`n") | ConvertFrom-Json
}

$repo = "library/debian"
$tag = "bookworm-slim"
Write-Output "Resolving debian:$tag (linux/amd64) on Docker Hub"
$token = (Get-Json "https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull" @()).token
$auth = "Authorization: Bearer $token"
$accept = "Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json"
$index = Get-Json "https://registry-1.docker.io/v2/$repo/manifests/$tag" @($auth, $accept)
$manifest = $index
if ($index.manifests) {
	$entry = $index.manifests | Where-Object { $_.platform.os -eq "linux" -and $_.platform.architecture -eq "amd64" } | Select-Object -First 1
	if (-not $entry) { Fail "no linux/amd64 image for debian:$tag" }
	$manifest = Get-Json "https://registry-1.docker.io/v2/$repo/manifests/$($entry.digest)" @($auth, $accept)
}
$layers = @($manifest.layers)
if ($layers.Count -ne 1) { Fail "expected a single-layer image, got $($layers.Count) layers" }
$layer = $layers[0]
$digest = $layer.digest
$mb = [math]::Round($layer.size / 1MB, 1)

$work = Join-Path $env:TEMP "godotpod-distro"
New-Item -ItemType Directory -Force -Path $work | Out-Null
$gz = Join-Path $work "debian-$tag.tar.gz"
$tar = Join-Path $work "debian-$tag.tar"
Write-Output "Downloading Debian 12 rootfs ($mb MB)"
# curl drops the Authorization header when the registry redirects to its blob CDN.
& $curl -fL --retry 3 -sS -H $auth -o $gz "https://registry-1.docker.io/v2/$repo/blobs/$digest"
if ($LASTEXITCODE -ne 0) { Fail "downloading the rootfs failed (curl exit $LASTEXITCODE)" }
# .NET directly: trimmed Windows images may lack Get-FileHash.
$sha = [Security.Cryptography.SHA256]::Create()
$fs = [IO.File]::OpenRead($gz)
try { $hash = -join ($sha.ComputeHash($fs) | ForEach-Object { $_.ToString("x2") }) } finally { $fs.Dispose(); $sha.Dispose() }
if ("sha256:$hash" -ne $digest) { Fail "rootfs checksum mismatch (got sha256:$hash, expected $digest)" }
Write-Output "Verified $digest"

# Plain .tar: every `wsl --import` version accepts it.
$in = [IO.File]::OpenRead($gz)
try {
	$out = [IO.File]::Create($tar)
	try {
		$z = New-Object IO.Compression.GZipStream($in, [IO.Compression.CompressionMode]::Decompress)
		$z.CopyTo($out)
		$z.Dispose()
	} finally { $out.Dispose() }
} finally { $in.Dispose() }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Write-Output "Importing as WSL2 distro '$Name' into $InstallDir"
$log = Invoke-Native { wsl.exe --import $Name $InstallDir $tar --version 2 }
$rc = $LASTEXITCODE
$log -replace "`0", "" | Where-Object { $_.Trim() } | ForEach-Object { Write-Output $_ }
Remove-Item -Force $gz, $tar -ErrorAction SilentlyContinue
if ($rc -ne 0) {
	if (($log -join " ") -match "HCS_E_HYPERV_NOT_INSTALLED|VirtualMachinePlatform|0x80370102|Virtual Machine Platform") {
		Fail "WSL2 needs the Virtual Machine Platform feature: run 'wsl --install --no-distribution' once and reboot"
	}
	Fail "wsl --import failed (exit $rc)"
}
Write-Output "Imported '$Name'"
