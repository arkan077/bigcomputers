# Loads the functions of client-agent.ps1 without its window and runs them against a live relay.
param([int]$Port, [string]$Code, [int]$StalledPort)
$ErrorActionPreference = 'Stop'
$file = Join-Path (Split-Path $PSScriptRoot) 'client-agent.ps1'

# ParseFile decodes the file the way this PowerShell version does, so 5.1 also checks the encoding.
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errors)
if ($errors.Count) { $errors | ForEach-Object { "line $($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }

$source = [regex]::Match($ast.Extent.Text, "(?s)-TypeDefinition @'\r?\n(.*?)\r?\n'@").Groups[1].Value
if (-not $source) { 'C# source not found'; exit 1 }
# The real class must compile. It is renamed so that a recorder can take its place.
Add-Type -TypeDefinition $source.Replace('RemoteSupportInput', 'RemoteSupportInputCompiled')
Add-Type -TypeDefinition @'
using System.Collections.Generic;
public static class RemoteSupportInput {
  public static List<string> Log = new List<string>();
  public static void Move(double x, double y) { Log.Add("move " + x.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture)); }
  public static void Click(double x, double y, int button) { Log.Add("click"); }
  public static void KeyDown(string code) { Log.Add("down " + code); }
  public static void KeyUp(string code) { Log.Add("up " + code); }
  public static void ReleaseAllKeys() { Log.Add("release"); }
}
'@
$ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $false) |
  Where-Object Name -ne 'Add-Label' | ForEach-Object { . ([scriptblock]::Create($_.Extent.Text)) }

function New-Stub { $s = [pscustomobject]@{ Enabled = $false; Text = '' }; 'Stop', 'Start', 'Refresh' | ForEach-Object { $s | Add-Member ScriptMethod $_ {} }; $s }
$timer = New-Stub; $inputTimer = New-Stub; $status = New-Stub; $connect = New-Stub; $disconnect = New-Stub; $consent = New-Stub; $approveButton = New-Stub; $codeBox = New-Stub; $codeBox.Text = $Code
$script:approved = $false; $script:operatorPresent = $false; $script:pendingMove = $null; $script:recvText = [IO.MemoryStream]::new()
$script:operatorId = ''; $script:approvedId = ''; $script:sendTask = $null; $script:recvTask = $null; $script:outbox = [Collections.Generic.Queue[string]]::new()
$script:ws = [Net.WebSockets.ClientWebSocket]::new(); $script:ws.Options.Proxy = $null
$script:connectClock = [Diagnostics.Stopwatch]::StartNew()
$script:connectTask = $script:ws.ConnectAsync([Uri]"ws://127.0.0.1:$Port/ws", [Threading.CancellationToken]::None)
while ($script:connectTask) { Complete-Connect; Start-Sleep -Milliseconds 30 }

$clock = [Diagnostics.Stopwatch]::StartNew(); $sent = $false; $log = [RemoteSupportInput]::Log
while ($clock.Elapsed.TotalSeconds -lt 30 -and $script:ws) {
  Receive-Pending; Invoke-Outbox
  if ($approveButton.Enabled -and -not $sent) { if ($log.Count) { 'input before approval'; exit 1 }; $script:approvedId = $script:operatorId; Send-Message @{ type = 'approve'; operatorId = $script:operatorId }; $sent = $true; $clock.Restart() }
  if ($log.Count -and $log[$log.Count - 1] -eq 'move 0.25') { break }
  Start-Sleep -Milliseconds 30
}
$seen = $log -join ','; "input calls: $($log.Count), after $($clock.ElapsedMilliseconds) ms"
if ($seen -notmatch '(^|,)move 1\.00,down KeyA,move 0\.25$') { "wrong order: $seen"; exit 1 }
if ($clock.Elapsed.TotalSeconds -gt 5) { 'too slow'; exit 1 }
# Losing the operator, or a server that swaps operators, must take control away at once.
Invoke-ServerMessage ([pscustomobject]@{ type = 'operator_present'; operatorId = 'other' })
Invoke-ServerMessage ([pscustomobject]@{ type = 'state'; state = 'approved'; operatorId = 'other' })
if ($script:approved) { 'an operator who was not approved got control'; exit 1 }
$count = $log.Count; Invoke-ServerMessage ([pscustomobject]@{ type = 'input'; action = 'click'; x = 0; y = 0; button = 0 })
if ($log.Count -ne $count) { 'input accepted without approval'; exit 1 }
Invoke-ServerMessage ([pscustomobject]@{ type = 'operator_left' })
if ($script:operatorPresent -or $approveButton.Enabled -or $log[$log.Count - 1] -ne 'release') { 'operator_left did not reset the window'; exit 1 }
Stop-Session 'done'
if ($script:ws -or $log[$log.Count - 1] -ne 'release') { 'disconnect did not clean up'; exit 1 }

# Disconnecting must work while the network is stuck in the middle of a frame.
$script:ws = [Net.WebSockets.ClientWebSocket]::new(); $script:ws.Options.Proxy = $null
[void]$script:ws.ConnectAsync([Uri]"ws://127.0.0.1:$StalledPort/ws", [Threading.CancellationToken]::None).GetAwaiter().GetResult()
Start-Receive; $script:approved = $true; $frame = 'A' * 5000000
for ($i = 0; $i -lt 20; $i++) { Send-Message @{ type = 'frame'; data = $frame }; Start-Sleep -Milliseconds 50 }
if (Test-SendReady) { 'the network was not stuck, so this checks nothing'; exit 1 }
$clock.Restart(); Stop-Session 'done'; "disconnect on a stuck network: $($clock.ElapsedMilliseconds) ms"
if ($script:approved -or $script:ws -or $clock.ElapsedMilliseconds -gt 2500) { 'disconnect waited for the network'; exit 1 }
exit 0
