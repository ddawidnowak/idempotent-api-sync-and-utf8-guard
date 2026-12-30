#!/usr/bin/env pwsh
<#
.SYNOPSIS
  End-to-end validation harness for idempotent-api-sync-and-utf8-guard.

.DESCRIPTION
  Verifies:
    1. Required repository files exist
    2. n8n workflow JSON structure, error outputs, Switch fallback, Loop Over Items wiring, and credential hygiene
    3. Oracle 19c PL/SQL UTF-8 XML guard static invariants (LENGTH + LENGTHB + XML entities + no raw SUBSTRB)
    4. Generic secret-hygiene checks across tracked source files
    5. Node.js unit, structural, and mutation test suite (`node --test`) plus CLI demo (`node src/demo.mjs`)
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$Failures = New-Object System.Collections.Generic.List[string]
$PassedChecks = 0

function Assert-Check {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][bool]$Condition,
    [string]$Detail = ''
  )
  if ($Condition) {
    $script:PassedChecks += 1
    Write-Host "[PASS] $Name" -ForegroundColor Green
  } else {
    $msg = if ($Detail) { "$Name — $Detail" } else { $Name }
    $script:Failures.Add($msg)
    Write-Host "[FAIL] $msg" -ForegroundColor Red
  }
}

Write-Host "=== Running Validation Suite for idempotent-api-sync-and-utf8-guard ===" -ForegroundColor Cyan

# 1. Required files check
$RequiredFiles = @(
  'package.json',
  'src/lock-store.mjs',
  'src/utf8-xml-guard.mjs',
  'src/mock-api.mjs',
  'src/sync-engine.mjs',
  'src/demo.mjs',
  'oracle/utf8_xml_guard.sql',
  'workflows/idempotent-sync-template.json',
  'tests/utf8-xml-guard.test.mjs',
  'tests/sync-engine.test.mjs',
  'tests/workflow-structure.test.mjs',
  'scripts/validate-suite.ps1',
  '.github/workflows/ci.yml',
  'README.md',
  'LICENSE',
  '.gitignore'
)

foreach ($relPath in $RequiredFiles) {
  $fullPath = Join-Path $RepoRoot $relPath
  Assert-Check -Name "File exists: $relPath" -Condition (Test-Path -LiteralPath $fullPath)
}

# 2. Validate n8n workflow JSON structure & security
$WorkflowPath = Join-Path $RepoRoot 'workflows/idempotent-sync-template.json'
$WorkflowRaw = Get-Content -LiteralPath $WorkflowPath -Raw -Encoding UTF8
$Workflow = $WorkflowRaw | ConvertFrom-Json

Assert-Check -Name 'Workflow has explicit UTC timezone' -Condition ($Workflow.settings.timezone -eq 'UTC')
Assert-Check -Name 'Workflow has no $env. references' -Condition ($WorkflowRaw -notmatch '\$env\.')
Assert-Check -Name 'Workflow has no hardcoded Bearer tokens' -Condition ($WorkflowRaw -notmatch 'Bearer\s+[A-Za-z0-9._-]{8,}')

$NodeNames = @{}
foreach ($n in $Workflow.nodes) {
  $NodeNames[$n.name] = $n
}

$HttpNodes = @($Workflow.nodes | Where-Object { $_.type -eq 'n8n-nodes-base.httpRequest' })
Assert-Check -Name 'Workflow contains HTTP Request nodes' -Condition ($HttpNodes.Count -ge 5)

foreach ($httpNode in $HttpNodes) {
  $hasAuth = ($httpNode.parameters.authentication -eq 'genericCredentialType') -and ($httpNode.parameters.genericAuthType -eq 'httpBearerAuth')
  $hasRetry = ($httpNode.retryOnFail -eq $true) -and ($httpNode.maxTries -ge 2) -and ($httpNode.waitBetweenTries -le 5000)
  $optionsProp = $httpNode.parameters.PSObject.Properties['options']
  $hasTimeout = ($null -ne $optionsProp) -and ($null -ne $optionsProp.Value) -and ($null -ne $optionsProp.Value.PSObject.Properties['timeout']) -and ($optionsProp.Value.timeout -gt 0)
  $hasErrorOut = ($httpNode.onError -eq 'continueErrorOutput')
  $connObj = $Workflow.connections.PSObject.Properties[$httpNode.name]
  $hasWiredErr = ($null -ne $connObj) -and ($null -ne $connObj.Value) -and ($null -ne $connObj.Value.PSObject.Properties['main']) -and (@($connObj.Value.main).Count -ge 2) -and (@($connObj.Value.main[1]).Count -ge 1)

  Assert-Check -Name "HTTP node '$($httpNode.name)' auth+retry+timeout+error wired" `
    -Condition ($hasAuth -and $hasRetry -and $hasTimeout -and $hasErrorOut -and $hasWiredErr) `
    -Detail "auth=$hasAuth retry=$hasRetry timeout=$hasTimeout onError=$hasErrorOut wiredErr=$hasWiredErr"
}

$SwitchNode = $Workflow.nodes | Where-Object { $_.type -eq 'n8n-nodes-base.switch' } | Select-Object -First 1
Assert-Check -Name 'Switch node configures fallbackOutput=extra' `
  -Condition (($null -ne $SwitchNode) -and ($SwitchNode.parameters.options.fallbackOutput -eq 'extra'))

$LoopNode = $Workflow.nodes | Where-Object { $_.type -eq 'n8n-nodes-base.splitInBatches' } | Select-Object -First 1
Assert-Check -Name 'Loop Over Items enforces batchSize=1' `
  -Condition (($null -ne $LoopNode) -and ($LoopNode.parameters.batchSize -eq 1))

# 3. Validate Oracle PL/SQL UTF-8 XML Guard invariants
$SqlPath = Join-Path $RepoRoot 'oracle/utf8_xml_guard.sql'
$SqlRaw = Get-Content -LiteralPath $SqlPath -Raw -Encoding UTF8

Assert-Check -Name 'PL/SQL defines truncate_utf8_xml_safe' -Condition ($SqlRaw -match 'FUNCTION\s+truncate_utf8_xml_safe')
Assert-Check -Name 'PL/SQL checks both LENGTH() and LENGTHB()' -Condition (($SqlRaw -match 'LENGTH\(') -and ($SqlRaw -match 'LENGTHB\('))
Assert-Check -Name 'PL/SQL escapes all 5 XML entities' -Condition (
  ($SqlRaw -match '&amp;') -and ($SqlRaw -match '&lt;') -and ($SqlRaw -match '&gt;') -and ($SqlRaw -match '&quot;') -and ($SqlRaw -match '&apos;')
)
$RawSubstrbHits = @($SqlRaw -split "`n" | Where-Object { $_ -notmatch '^\s*--' -and $_ -match '\bSUBSTRB\s*\(' })
Assert-Check -Name 'PL/SQL avoids raw SUBSTRB() execution calls' -Condition ($RawSubstrbHits.Count -eq 0)
Assert-Check -Name 'PL/SQL includes anonymous self-test block' -Condition ($SqlRaw -match 'ALL ORACLE UTF-8 XML GUARD TESTS PASSED')

# 4. Secret-hygiene scan across repository text files
$SecretRegex = '(?i)(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----)'
$FilesToScan = @(Get-ChildItem -Path $RepoRoot -Recurse -File | Where-Object {
  $_.FullName -notmatch '[\\/]\.git[\\/]' -and $_.Name -ne 'validate-suite.ps1'
})

$SecretHits = New-Object System.Collections.Generic.List[string]
foreach ($file in $FilesToScan) {
  $content = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
  if ($content -and ($content -match $SecretRegex)) {
    $SecretHits.Add($file.FullName)
  }
}
Assert-Check -Name 'Zero hardcoded credentials or private keys detected' -Condition ($SecretHits.Count -eq 0) -Detail ($SecretHits -join ', ')

# 5. Execute Node.js test suite & CLI demo
$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($null -eq $NodeCmd) {
  Assert-Check -Name 'Node.js runtime available on PATH' -Condition $false -Detail 'Install Node.js >= 22'
} else {
  Write-Host "`n--- Running node --test ---" -ForegroundColor Cyan
  Push-Location $RepoRoot
  try {
    $TestFiles = @(Get-ChildItem -Path (Join-Path $RepoRoot 'tests') -Filter '*.test.mjs' | Sort-Object Name | ForEach-Object { $_.FullName })
    if ($TestFiles.Count -gt 0) {
      & node --test @TestFiles
      Assert-Check -Name 'Node.js test suite (node --test)' -Condition ($LASTEXITCODE -eq 0)
    } else {
      Assert-Check -Name 'Node.js test suite (node --test)' -Condition $false -Detail 'No *.test.mjs files found in tests/'
    }

    Write-Host "`n--- Running node src/demo.mjs ---" -ForegroundColor Cyan
    & node src/demo.mjs
    Assert-Check -Name 'CLI demo (node src/demo.mjs)' -Condition ($LASTEXITCODE -eq 0)
  } finally {
    Pop-Location
  }
}

Write-Host "`n=== Validation Summary: $PassedChecks passed, $($Failures.Count) failed ===" -ForegroundColor Cyan
if ($Failures.Count -gt 0) {
  foreach ($f in $Failures) {
    Write-Host "  - $f" -ForegroundColor Red
  }
  exit 1
}

exit 0
