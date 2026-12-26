param([ValidateRange(1024,65535)][int]$Port=3188)
$ErrorActionPreference='Stop'
$Url="http://127.0.0.1:$Port"
Invoke-WebRequest -Uri $Url -SessionVariable ApacSession -UseBasicParsing -TimeoutSec 5 | Out-Null
$Bootstrap=Invoke-RestMethod "$Url/api/decision/session" -WebSession $ApacSession -Headers @{Referer="$Url/"}
$Health=Invoke-RestMethod "$Url/api/health" -WebSession $ApacSession
if ($Port -eq 3188 -and ($Health.data.dataMode -ne 'demo' -or $Health.data.fusionPolicy.readOnly -ne $true)) {
    throw 'Not the read-only community demo. Refusing to stop.'
}
$ExpectedName = (-join [char[]](0x76ae,0x76ae,0x867e)) + ' APAC ' + (-join [char[]](0x5de5,0x4f5c,0x53f0))
$PackageVersion = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot 'package.json') | ConvertFrom-Json).version
if($PackageVersion -notmatch '^\d+\.\d+\.\d+$' -or $Health.data.name -ne $ExpectedName -or
   $Health.data.version -notin @('4.0.0','5.0.0',$PackageVersion)){throw 'Unexpected service; refusing to stop.'}
Invoke-RestMethod "$Url/api/system/shutdown" -Method Post -WebSession $ApacSession -Headers @{Origin=$Url;'X-CSRF-Token'=$Bootstrap.data.csrfToken;'Idempotency-Key'=[guid]::NewGuid().ToString()} -ContentType 'application/json' -Body '{}' | Out-Null
Write-Output "Shutdown requested for APAC workbench on port $Port. No unrelated Node processes were stopped."
