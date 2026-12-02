<#
.SYNOPSIS
  Gives cloud-mapper its own read-only way into an AKS cluster: applies the reader ServiceAccount
  and roles (kubernetes-reader.yaml, generated for your namespaces), then writes a kubeconfig that
  holds only a short-lived token for that account. cloud-mapper then never holds the cluster's
  admin credential.

.DESCRIPTION
  For a cluster without Entra ID integration, where `az aks get-credentials` hands out a local
  account with admin rights. Run it as someone who may create roles in the cluster, with -Context
  naming that admin context. It never prints the token; the kubeconfig goes to -OutFile, readable
  only by you. Run it again when the token expires (-Hours, default 168 = 7 days).

  -DryRun prints every kubectl and node command and changes nothing.

.EXAMPLE
  .\kubeconfig-reader.ps1 -Context <admin context> -Namespaces demo-idp,ingress-nginx -DryRun
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Context,
  [Parameter(Mandatory)] [string[]] $Namespaces,
  [string] $SaNamespace = 'cloud-mapper',
  [ValidateRange(1, 8760)] [int] $Hours = 168,
  [string] $ContextName = 'cloud-mapper-reader',
  [string] $OutFile = (Join-Path $env:LOCALAPPDATA 'cloud-mapper\kubeconfig-cloud-mapper'),
  [switch] $DryRun
)
$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')

function Invoke-Tool {
  param([string] $Tool, [string[]] $ToolArgs, [switch] $Secret)
  if ($DryRun) { Write-Host "$Tool $($ToolArgs -join ' ')"; return 'dry-run' }
  $out = & $Tool @ToolArgs
  if ($LASTEXITCODE -ne 0) { throw "$Tool $($ToolArgs[0]) failed (exit $LASTEXITCODE)" }
  return ($out | Out-String).Trim()
}

if (-not $DryRun -and ($OutFile -match 'OneDrive|Dropbox|iCloud|\\Documents\\')) {
  throw "OutFile is in a synced folder; choose one under LOCALAPPDATA"
}

# 1. The roles, generated from what cloud-mapper reads, for these namespaces only.
$manifest = Join-Path $env:TEMP "cloud-mapper-reader-$PID.yaml"
Invoke-Tool 'node' @((Join-Path $repo 'tools\gen-k8s-reader.mjs'), '--namespaces', ($Namespaces -join ','), '--sa-namespace', $SaNamespace) | ForEach-Object {
  if (-not $DryRun) { [System.IO.File]::WriteAllText($manifest, "$_`n") }
}
Invoke-Tool 'kubectl' @('--context', $Context, 'apply', '-f', $manifest) | Out-Null
if (-not $DryRun) { Remove-Item $manifest }

# 2. A token for the reader account only, and the cluster's address and CA from the admin context.
$token = Invoke-Tool 'kubectl' @('--context', $Context, '-n', $SaNamespace, 'create', 'token', 'cloud-mapper-reader', '--duration', "$($Hours)h") -Secret
$server = Invoke-Tool 'kubectl' @('config', 'view', '--raw', '--minify', '--context', $Context, '-o', 'jsonpath={.clusters[0].cluster.server}')
$ca = Invoke-Tool 'kubectl' @('config', 'view', '--raw', '--minify', '--context', $Context, '-o', 'jsonpath={.clusters[0].cluster.certificate-authority-data}')

# 3. A kubeconfig with that token alone; its context name goes in the env file's kubernetes.context.
$kubeconfig = @"
apiVersion: v1
kind: Config
clusters:
- name: $ContextName
  cluster:
    server: $server
    certificate-authority-data: $ca
users:
- name: $ContextName
  user:
    token: $token
contexts:
- name: $ContextName
  context:
    cluster: $ContextName
    user: $ContextName
current-context: $ContextName
"@
if ($DryRun) {
  Write-Host "would write a kubeconfig (token included) to $OutFile, readable only by $env:USERNAME"
} else {
  New-Item -ItemType Directory -Force -Path (Split-Path $OutFile) | Out-Null
  [System.IO.File]::WriteAllText($OutFile, $kubeconfig)
  & icacls $OutFile /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null
  Remove-Variable token, kubeconfig
  # Prove it is read-only: it can list pods, and cannot read secrets.
  $canPods = & kubectl --kubeconfig $OutFile auth can-i list pods -n $Namespaces[0] 2>$null
  $canSecrets = & kubectl --kubeconfig $OutFile auth can-i get secrets -n $Namespaces[0] 2>$null
  Write-Host "Done. Kubeconfig: $OutFile (only you can read it), valid $Hours h."
  Write-Host "  can list pods in $($Namespaces[0]): $canPods   can read secrets: $canSecrets (must be no)"
  Write-Host "  Env file: kubernetes.context = $ContextName; set kubernetes.kubeconfig to $OutFile (or KUBECONFIG)."
}
