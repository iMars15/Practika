#Requires -Version 5.1
#Requires -RunAsAdministrator

[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('controller', 'agent')]
    [string] $Role,

    [Parameter(Mandatory)]
    [string] $Config,

    [string] $TlsDir,

    [string] $NodePath = (Join-Path $env:ProgramFiles 'nodejs\node.exe')
)

$ErrorActionPreference = 'Stop'
$Role = $Role.ToLowerInvariant()
$source = Split-Path -Parent $PSScriptRoot
$Config = (Resolve-Path -LiteralPath $Config).ProviderPath
$NodePath = (Resolve-Path -LiteralPath $NodePath).ProviderPath
if (!$TlsDir) { $TlsDir = Split-Path -Parent $Config }
$TlsDir = (Resolve-Path -LiteralPath $TlsDir).ProviderPath

& $NodePath -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Install Node.js 22+ for all users or supply -NodePath.' }
$settings = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json
if (!$settings -or $settings -is [array] -or $settings -isnot [pscustomobject]) {
    throw 'The configuration must be a JSON object.'
}

# Separate identities protect controller credentials on a shared Windows host.
$serviceSid = if ($Role -eq 'controller') { 'S-1-5-19' } else { 'S-1-5-20' }
$serviceAccount = [Security.Principal.SecurityIdentifier]::new($serviceSid)
$systemAccount = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$installDir = Join-Path $env:ProgramData ("BareCluster-" + $Role)
$program = Join-Path $installDir 'src'
$data = Join-Path $installDir 'data'
$configPath = Join-Path $installDir ($Role + '.json')
$taskName = "BareCluster-$Role"

function New-InstallDirectory([string] $Path, [string] $ServiceAccess) {
    if (Test-Path -LiteralPath $Path) {
        $item = Get-Item -LiteralPath $Path -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Expected a normal directory at $Path"
        }
        $owner = (Get-Acl -LiteralPath $Path).GetOwner([Security.Principal.SecurityIdentifier])
        if ($owner -ne $administrators -and $owner -ne $systemAccount) {
            throw "The install directory must be owned by Administrators or SYSTEM: $Path"
        }
    } else {
        [IO.Directory]::CreateDirectory($Path) | Out-Null
    }

    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($administrators)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($account in $administrators, $systemAccount, $serviceAccount) {
        $rights = if ($account -eq $serviceAccount) { $ServiceAccess } else { 'FullControl' }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            $account, $rights, 'ContainerInherit, ObjectInherit', 'None', 'Allow'
        ))
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

function Read-TlsFile([string] $Name) {
    if ([string]::IsNullOrWhiteSpace($Name)) { throw 'Missing TLS file in configuration.' }
    $path = if ([IO.Path]::IsPathRooted($Name)) { $Name } else { Join-Path $TlsDir $Name }
    return ,([IO.File]::ReadAllBytes($path))
}

$certFiles = @{}
if ($settings.tls) {
    $certFiles["$Role.crt"] = Read-TlsFile $settings.tls.certFile
    $certFiles["$Role.key"] = Read-TlsFile $settings.tls.keyFile
    $settings.tls = [pscustomobject]@{ certFile = "$Role.crt"; keyFile = "$Role.key" }
}
if ($Role -eq 'controller') {
    if ($settings.agentCaFile) {
        $certFiles['ca.crt'] = Read-TlsFile $settings.agentCaFile
        $settings.agentCaFile = 'ca.crt'
    }
    $settings | Add-Member -NotePropertyName stateFile -NotePropertyValue (Join-Path $data 'controller-state.json') -Force
}

New-InstallDirectory $installDir 'ReadAndExecute'
if ($Role -eq 'controller') { New-InstallDirectory $data 'Modify' }
if (Test-Path -LiteralPath $program) {
    $item = Get-Item -LiteralPath $program -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a normal directory at $program"
    }
} else {
    [IO.Directory]::CreateDirectory($program) | Out-Null
}

$task = Get-ScheduledTask -TaskName $taskName -TaskPath '\' -ErrorAction SilentlyContinue
if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
Copy-Item -LiteralPath (Join-Path $source 'package.json') -Destination $installDir -Force
Get-ChildItem -LiteralPath (Join-Path $source 'src') -Filter '*.js' -File |
    Copy-Item -Destination $program -Force
foreach ($file in $certFiles.Keys) {
    [IO.File]::WriteAllBytes((Join-Path $installDir $file), $certFiles[$file])
}
[IO.File]::WriteAllText($configPath, ($settings | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))

$entrypoint = Join-Path $program "$Role.js"
$arguments = '"{0}" "{1}"' -f $entrypoint, $configPath
$action = New-ScheduledTaskAction -Execute $NodePath -Argument $arguments -WorkingDirectory $installDir
$trigger = New-ScheduledTaskTrigger -AtStartup
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $serviceSid -LogonType ServiceAccount
$taskSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 60 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -TaskPath '\' -Action $action -Trigger $trigger `
    -Principal $taskPrincipal -Settings $taskSettings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName -TaskPath '\'
Write-Output "Started $taskName. Check it with Get-ScheduledTask -TaskName $taskName."
