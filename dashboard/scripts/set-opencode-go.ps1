# Windows only. Does not contact a provider, accept a plaintext key argument,
# change environment variables, or start the dashboard.
[CmdletBinding()]
param([ValidateSet('opencode-go','astra')][string]$Provider = 'opencode-go')
$Provider = $Provider.ToLowerInvariant()
$label = if ($Provider -eq 'astra') { 'Astra' } else { 'OpenCode Go' }
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) {
    throw 'This key store requires the current Windows user and DPAPI.'
}
$projectRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$keyDirectory = Join-Path $projectRoot 'user-data'
$keyFile = Join-Path $keyDirectory ($Provider + '.key')
$secureKey = $null
$keyPtr = [IntPtr]::Zero
$tempFile = $null
$stream = $null
$createdTemp = $false
try {
    $secureKey = Read-Host -Prompt "$label API key (hidden)" -AsSecureString
    if ($null -eq $secureKey -or $secureKey.Length -lt 1 -or $secureKey.Length -gt 4096) {
        throw 'Invalid key length.'
    }
    # Reject paste mistakes before replacing any previously working key.
    # Inspect characters individually without materializing a managed string.
    $keyPtr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($secureKey)
    for ($i=0; $i -lt $secureKey.Length; $i++) {
        $ch = [Runtime.InteropServices.Marshal]::ReadInt16($keyPtr,2*$i)
        if ($ch -lt 33 -or $ch -gt 126) { throw 'Whitespace or invalid character.' }
    }
    $protected = ConvertFrom-SecureString -SecureString $secureKey
    $null = [IO.Directory]::CreateDirectory($keyDirectory)
    if (([IO.File]::GetAttributes($keyDirectory) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Unsafe directory.' }
    $tempFile = Join-Path $keyDirectory ([IO.Path]::GetRandomFileName())
    $stream = [IO.File]::Open($tempFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    $createdTemp = $true
    $encoded = [Text.Encoding]::ASCII.GetBytes($protected)
    $stream.Write($encoded,0,$encoded.Length)
    $stream.Flush($true)
    $stream.Dispose()
    $stream = $null
    if ([IO.File]::Exists($keyFile)) {
        if (([IO.File]::GetAttributes($keyFile) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Unsafe key file.' }
        [IO.File]::Replace($tempFile,$keyFile,[System.Management.Automation.Language.NullString]::Value)
    } else {
        [IO.File]::Move($tempFile,$keyFile)
    }
    Write-Output "$label profile saved with Windows CurrentUser DPAPI. Restart the dashboard to load it. No API request was made."
} catch {
    throw "$label profile was not saved. Check the key, current Windows user, and write permission on user-data."
} finally {
    if ($null -ne $stream) { $stream.Dispose() }
    if ($createdTemp -and [IO.File]::Exists($tempFile)) { [IO.File]::Delete($tempFile) }
    if ($keyPtr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($keyPtr) }
    if ($null -ne $secureKey) { $secureKey.Dispose() }
}
