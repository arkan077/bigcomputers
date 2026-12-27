param(
  [string]$DefaultServerUrl = 'ws://127.0.0.1:8788/ws',
  [string]$DefaultCode = ''
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Net.Http
[System.Windows.Forms.Application]::EnableVisualStyles()

if (-not ('RemoteSupportInput' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class RemoteSupportInput {
  static HashSet<ushort> down = new HashSet<ushort>();
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public U u; }
  [StructLayout(LayoutKind.Explicit)] struct U { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx,dy; public uint mouseData,dwFlags,time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk,scan; public uint flags,time; public IntPtr extra; }
  [DllImport("user32.dll", SetLastError=true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int n);
  static void Mouse(uint flags, int x, int y) {
    int w=Math.Max(1,GetSystemMetrics(0)-1), h=Math.Max(1,GetSystemMetrics(1)-1);
    INPUT i=new INPUT(); i.type=0; i.u.mi=new MOUSEINPUT{dx=(int)(Math.Max(0,Math.Min(1,x/(double)w))*65535),dy=(int)(Math.Max(0,Math.Min(1,y/(double)h))*65535),dwFlags=flags|0x8000|0x0001};
    SendInput(1,new INPUT[]{i},Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Move(double x,double y) { Mouse(0,(int)(x*Math.Max(1,GetSystemMetrics(0)-1)),(int)(y*Math.Max(1,GetSystemMetrics(1)-1))); }
  public static void Click(double x,double y,int button) { Move(x,y); uint down=button==2?0x0020u:button==1?0x0008u:0x0002u; uint up=button==2?0x0040u:button==1?0x0010u:0x0004u; Mouse(down,(int)(x*Math.Max(1,GetSystemMetrics(0)-1)),(int)(y*Math.Max(1,GetSystemMetrics(1)-1))); Mouse(up,(int)(x*Math.Max(1,GetSystemMetrics(0)-1)),(int)(y*Math.Max(1,GetSystemMetrics(1)-1))); }
  static ushort Vk(string c) {
    if(c==null)return 0;
    if(c.Length==4 && c.StartsWith("Key")) return (ushort)c[3];
    if(c.Length==6 && c.StartsWith("Digit")) return (ushort)c[5];
    switch(c){case "Enter":return 0x0D;case "NumpadEnter":return 0x0D;case "Tab":return 0x09;case "Space":return 0x20;case "Backspace":return 0x08;case "Delete":return 0x2E;case "Escape":return 0x1B;case "ArrowUp":return 0x26;case "ArrowDown":return 0x28;case "ArrowLeft":return 0x25;case "ArrowRight":return 0x27;case "Home":return 0x24;case "End":return 0x23;case "PageUp":return 0x21;case "PageDown":return 0x22;case "Insert":return 0x2D;case "ShiftLeft":case "ShiftRight":return 0x10;case "ControlLeft":case "ControlRight":return 0x11;case "AltLeft":case "AltRight":return 0x12;case "MetaLeft":case "MetaRight":return 0x5B;case "CapsLock":return 0x14;case "F1":return 0x70;case "F2":return 0x71;case "F3":return 0x72;case "F4":return 0x73;case "F5":return 0x74;case "F6":return 0x75;case "F7":return 0x76;case "F8":return 0x77;case "F9":return 0x78;case "F10":return 0x79;case "F11":return 0x7A;case "F12":return 0x7B;default:return 0;}
  }
  static void Key(ushort vk,bool up){ if(vk==0)return; INPUT i=new INPUT();i.type=1;i.u.ki=new KEYBDINPUT{vk=vk,flags=up?0x0002u:0u};SendInput(1,new INPUT[]{i},Marshal.SizeOf(typeof(INPUT))); }
  public static void KeyDown(string code) { ushort vk=Vk(code);if(vk!=0 && down.Add(vk))Key(vk,false); }
  public static void KeyUp(string code) { ushort vk=Vk(code);if(vk!=0){Key(vk,true);down.Remove(vk);} }
  public static void ReleaseAllKeys() { foreach(ushort vk in down)Key(vk,true);down.Clear();Key(0x10,true);Key(0x11,true);Key(0x12,true);Key(0x5B,true);Key(0x5C,true); }
}
'@
}

$script = $PSCommandPath
$isAdmin = ([Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$form = [System.Windows.Forms.Form]::new(); $form.Text='מענה — תוכנת לקוח'; $form.Size=[Drawing.Size]::new(590,465); $form.StartPosition='CenterScreen'; $form.RightToLeft='Yes'; $form.RightToLeftLayout=$true; $form.BackColor=[Drawing.Color]::FromArgb(243,246,248); $form.Font=[Drawing.Font]::new('Segoe UI',10)
function Add-Label($text,$x,$y,$w,$h,$size=10,$bold=$false){$l=[System.Windows.Forms.Label]::new();$l.Text=$text;$l.Location=[Drawing.Point]::new($x,$y);$l.Size=[Drawing.Size]::new($w,$h);if($bold){$l.Font=[Drawing.Font]::new('Segoe UI',$size,[Drawing.FontStyle]::Bold)}else{$l.Font=[Drawing.Font]::new('Segoe UI',$size)};$form.Controls.Add($l);return $l}
Add-Label 'בקשת תמיכה מרחוק' 28 20 500 42 20 $true | Out-Null
Add-Label 'התחברות מחייבת אישור שלך. תוכל/י לנתק בכל רגע.' 30 65 520 30 | Out-Null
Add-Label 'כתובת שרת' 30 112 100 25 | Out-Null
$serverBox=[System.Windows.Forms.TextBox]::new();$serverBox.Text=$DefaultServerUrl;$serverBox.Location=[Drawing.Point]::new(145,108);$serverBox.Size=[Drawing.Size]::new(390,28);$serverBox.RightToLeft='No';$form.Controls.Add($serverBox)
Add-Label 'קוד מפגש' 30 153 100 25 | Out-Null
$codeBox=[System.Windows.Forms.TextBox]::new();$codeBox.Location=[Drawing.Point]::new(145,149);$codeBox.Size=[Drawing.Size]::new(390,28);$codeBox.RightToLeft='No';$codeBox.Text=$DefaultCode;$form.Controls.Add($codeBox)
$status=Add-Label $(if($isAdmin){'הרשאת מנהל פעילה. בדוק/י את הפרטים ואשר/י התחברות.'}else{'לפני חיבור תתבקש הרשאת מנהל דרך Windows UAC.'}) 30 195 520 52
$consent=[System.Windows.Forms.CheckBox]::new();$consent.Text='אני מאשר/ת שיתוף מסך ושליטה זמנית בעכבר ובמקלדת על ידי נציג התמיכה.';$consent.Location=[Drawing.Point]::new(30,260);$consent.Size=[Drawing.Size]::new(520,42);$consent.Enabled=$isAdmin;$form.Controls.Add($consent)
$connect=[System.Windows.Forms.Button]::new();$connect.Text='בקשת הרשאת מנהל והתחברות';$connect.Location=[Drawing.Point]::new(30,320);$connect.Size=[Drawing.Size]::new(260,42);$connect.BackColor=[Drawing.Color]::FromArgb(18,108,131);$connect.ForeColor=[Drawing.Color]::White;$connect.FlatStyle='Flat';$form.Controls.Add($connect)
$disconnect=[System.Windows.Forms.Button]::new();$disconnect.Text='ניתוק מיידי';$disconnect.Location=[Drawing.Point]::new(310,320);$disconnect.Size=[Drawing.Size]::new(150,42);$disconnect.BackColor=[Drawing.Color]::FromArgb(163,58,57);$disconnect.ForeColor=[Drawing.Color]::White;$disconnect.FlatStyle='Flat';$disconnect.Enabled=$false;$form.Controls.Add($disconnect)
$approveButton=[System.Windows.Forms.Button]::new();$approveButton.Text='אישור שיתוף ושליטה';$approveButton.Location=[Drawing.Point]::new(30,365);$approveButton.Size=[Drawing.Size]::new(260,38);$approveButton.BackColor=[Drawing.Color]::FromArgb(28,129,83);$approveButton.ForeColor=[Drawing.Color]::White;$approveButton.FlatStyle='Flat';$approveButton.Enabled=$false;$form.Controls.Add($approveButton)
$timer=[System.Windows.Forms.Timer]::new();$timer.Interval=350
$inputTimer=[System.Windows.Forms.Timer]::new();$inputTimer.Interval=30
$script:ws=$null;$script:recvTask=$null;$script:recvBuf=$null;$script:approved=$false;$script:operatorPresent=$false;$script:frameCounter=0;$script:pendingMove=$null;$script:recvText=[IO.MemoryStream]::new()
$script:operatorId='';$script:approvedId='';$script:connectTask=$null;$script:connectClock=$null;$script:sendTask=$null;$script:outbox=[Collections.Generic.Queue[string]]::new()

function Start-Receive {
  $script:recvTask=$null
  if($script:ws -and $script:ws.State -eq [Net.WebSockets.WebSocketState]::Open){$script:recvBuf=[byte[]]::new(65536);$script:recvTask=$script:ws.ReceiveAsync([ArraySegment[byte]]::new($script:recvBuf),[Threading.CancellationToken]::None)}
}
# Sending never blocks the window: one message is on its way at a time, the others wait in the outbox.
function Send-Message($obj){$script:outbox.Enqueue(($obj|ConvertTo-Json -Compress -Depth 5));Invoke-Outbox}
function Test-SendReady {
  if($script:sendTask){if(-not $script:sendTask.IsCompleted){return $false};$task=$script:sendTask;$script:sendTask=$null;[void]$task.GetAwaiter().GetResult()}
  return ($script:ws -and $script:ws.State -eq [Net.WebSockets.WebSocketState]::Open)
}
function Invoke-Outbox {
  if($script:outbox.Count -and (Test-SendReady)){
    $bytes=[Text.Encoding]::UTF8.GetBytes($script:outbox.Dequeue())
    $script:sendTask=$script:ws.SendAsync([ArraySegment[byte]]::new($bytes),[Net.WebSockets.WebSocketMessageType]::Text,$true,[Threading.CancellationToken]::None)
  }
}
# Sharing and control stop here, on this computer, before anything is sent. Telling the server
# gets about a second at most; after that the connection is cut, and the server informs the operator.
function Stop-Session($message){
  $timer.Stop();$inputTimer.Stop()
  $script:approved=$false;$script:approvedId='';$script:operatorId='';$script:operatorPresent=$false;$script:pendingMove=$null
  [RemoteSupportInput]::ReleaseAllKeys()
  $socket=$script:ws;$script:ws=$null;$script:connectTask=$null;$script:outbox.Clear()
  $connect.Enabled=$true;$disconnect.Enabled=$false;$consent.Enabled=$true;$approveButton.Enabled=$false;$status.Text=$message;$status.Refresh()
  if($socket){
    try{
      if($socket.State -eq [Net.WebSockets.WebSocketState]::Open -and (-not $script:sendTask -or $script:sendTask.Wait(400))){
        $bytes=[Text.Encoding]::UTF8.GetBytes('{"type":"end"}')
        if($socket.SendAsync([ArraySegment[byte]]::new($bytes),[Net.WebSockets.WebSocketMessageType]::Text,$true,[Threading.CancellationToken]::None).Wait(300)){
          [void]$socket.CloseOutputAsync([Net.WebSockets.WebSocketCloseStatus]::NormalClosure,'ended',[Threading.CancellationToken]::None).Wait(300)
          # Give the server a moment to answer, otherwise an abrupt close can discard the message above.
          if($script:recvTask){[void]$script:recvTask.Wait(300)}
        }
      }
    }catch{}
    try{$socket.Abort()}catch{};$socket.Dispose()
  }
  $script:sendTask=$null;$script:recvTask=$null
}
# Called while the server is being reached. Render's free plan can need about a minute to wake up.
function Complete-Connect {
  if(-not $script:connectTask.IsCompleted){if($script:connectClock.Elapsed.TotalSeconds -gt 90){Stop-Session 'השרת לא ענה. בדוק/י את החיבור לאינטרנט ונסה/י שוב.'};return}
  $task=$script:connectTask;$script:connectTask=$null
  try{[void]$task.GetAwaiter().GetResult()}catch{Stop-Session ('החיבור נכשל: '+$_.Exception.GetBaseException().Message);return}
  Send-Message @{type='client';code=$codeBox.Text.Trim()};Start-Receive
  $status.Text='מחובר לשרת וממתין לנציג. שיתוף המסך יתחיל רק אחרי לחיצה שלך על "אישור שיתוף ושליטה".'
  $timer.Start()
}

function Invoke-ServerMessage($msg){
  if($msg.type -eq 'error'){
    $reason=switch($msg.message){'session unavailable'{'הקוד לא פעיל או שפג תוקפו. פתח/י את קישור התמיכה מחדש וקבל/י קוד חדש.'}'too many attempts'{'יותר מדי ניסיונות. נסה/י שוב בעוד דקה.'}default{'השרת דחה את החיבור: '+$msg.message}}
    Stop-Session $reason;return
  }
  if($msg.type -eq 'operator_present'){$script:approved=$false;$script:operatorPresent=$true;$script:operatorId=[string]$msg.operatorId;$approveButton.Enabled=$true;$status.Text='נציג התמיכה מחובר. לחץ/י על אישור שיתוף ושליטה כדי להתחיל.';return}
  if($msg.type -eq 'operator_left'){
    $script:approved=$false;$script:approvedId='';$script:operatorId='';$script:operatorPresent=$false;$script:pendingMove=$null
    [RemoteSupportInput]::ReleaseAllKeys();$approveButton.Enabled=$false
    $status.Text='הנציג התנתק והשיתוף נעצר. אם נציג יתחבר שוב, יידרש אישור חדש שלך.';return
  }
  if($msg.type -eq 'state'){
    # Only the operator whose approval was clicked in this window gets control, whatever the server says.
    if($msg.state -eq 'approved' -and $script:approvedId -and $msg.operatorId -eq $script:approvedId -and $script:operatorId -eq $script:approvedId){$script:approved=$true;$approveButton.Enabled=$false;$status.Text='החיבור פעיל באישור שלך. אפשר לנתק בכל רגע.'}
    elseif($msg.state -eq 'ended'){Stop-Session $(if($msg.reason -eq 'expired'){'זמן המפגש הסתיים.'}else{'נציג התמיכה סיים את המפגש.'})}
    return
  }
  if($msg.type -ne 'input' -or -not $script:approved){return}
  # Only the newest mouse position matters, so a move is held until the queue is empty.
  if($msg.action -eq 'move'){$script:pendingMove=$msg;return}
  Invoke-PendingMove
  if($msg.action -eq 'click'){[RemoteSupportInput]::Click([double]$msg.x,[double]$msg.y,[int]$msg.button)}
  elseif($msg.action -eq 'keyDown'){[RemoteSupportInput]::KeyDown([string]$msg.code)}
  elseif($msg.action -eq 'keyUp'){[RemoteSupportInput]::KeyUp([string]$msg.code)}
}
function Invoke-PendingMove {
  $move=$script:pendingMove;$script:pendingMove=$null
  if($move -and $script:approved){[RemoteSupportInput]::Move([double]$move.x,[double]$move.y)}
}
# Handles everything that is waiting, for at most 100 ms so the disconnect button stays responsive.
function Receive-Pending {
  $clock=[Diagnostics.Stopwatch]::StartNew()
  while($script:ws -and $script:recvTask -and $clock.ElapsedMilliseconds -lt 100){
    if(-not $script:recvTask.IsCompleted -and -not $script:recvTask.Wait(2)){break}
    $result=$script:recvTask.GetAwaiter().GetResult()
    if($result.MessageType -eq [Net.WebSockets.WebSocketMessageType]::Close){Stop-Session 'החיבור נסגר.';return}
    # Windows PowerShell 5.1 can deliver one message in several parts.
    $script:recvText.Write($script:recvBuf,0,$result.Count)
    if($result.EndOfMessage){
      $text=[Text.Encoding]::UTF8.GetString($script:recvText.ToArray());$script:recvText.SetLength(0)
      Invoke-ServerMessage ($text|ConvertFrom-Json)
      if(-not $script:ws){return}
    }
    Start-Receive
  }
  Invoke-PendingMove
}
# Captures the whole primary screen first and only then scales it down.
function Get-ScreenJpeg([int]$maxWidth=1280){
  $bounds=[Windows.Forms.Screen]::PrimaryScreen.Bounds
  $full=[Drawing.Bitmap]::new($bounds.Width,$bounds.Height);$image=$full;$g=$null;$ms=[IO.MemoryStream]::new()
  try{
    $g=[Drawing.Graphics]::FromImage($full)
    $g.CopyFromScreen($bounds.Location,[Drawing.Point]::Empty,$bounds.Size,[Drawing.CopyPixelOperation]::SourceCopy)
    if($bounds.Width -gt $maxWidth){
      $height=[Math]::Max(1,[int]($bounds.Height*$maxWidth/$bounds.Width))
      $image=[Drawing.Bitmap]::new($full,$maxWidth,$height)
    }
    $image.Save($ms,[Drawing.Imaging.ImageFormat]::Jpeg)
    return @{data=[Convert]::ToBase64String($ms.ToArray());width=$image.Width;height=$image.Height}
  }finally{
    if($g){$g.Dispose()};if(-not [object]::ReferenceEquals($image,$full)){$image.Dispose()};$full.Dispose();$ms.Dispose()
  }
}

$inputTimer.Add_Tick({
  if(-not $script:ws){return}
  if($script:connectTask){Complete-Connect;return}
  try{Receive-Pending;Invoke-Outbox}catch{Stop-Session 'החיבור נותק.'}
})
$timer.Add_Tick({
  if(-not $script:ws -or $script:ws.State -ne [Net.WebSockets.WebSocketState]::Open){Stop-Session 'החיבור נסגר.';return}
  # A frame is captured only when the previous one has left, so a slow network means fewer frames, not a queue.
  if(-not $script:approved){return}
  try{if($script:outbox.Count -or -not (Test-SendReady)){return}}catch{Stop-Session 'החיבור נותק.';return}
  try{$frame=Get-ScreenJpeg;$script:frameCounter++;Send-Message @{type='frame';data=$frame.data;width=$frame.width;height=$frame.height}}catch{Stop-Session 'לא ניתן לשדר את המסך.'}
})

$connect.Add_Click({
  if(-not $isAdmin){try{$hostExe=(Get-Process -Id $PID).Path;$elevatedArgs='-NoProfile -ExecutionPolicy Bypass -File "'+$script+'" -DefaultServerUrl "'+$DefaultServerUrl+'" -DefaultCode "'+$DefaultCode+'"';Start-Process -FilePath $hostExe -Verb RunAs -ArgumentList $elevatedArgs;$form.Close()}catch{[Windows.Forms.MessageBox]::Show('בקשת UAC בוטלה. לא התחיל חיבור.','לא ניתנה הרשאה')|Out-Null};return}
  if(-not $consent.Checked){$status.Text='צריך לסמן אישור לפני החיבור.';return};if($codeBox.Text.Trim() -notmatch '^\d{10}$'){$status.Text='קוד המפגש צריך להיות בן 10 ספרות. פתח/י קישור תמיכה חדש וקבל/י קוד חדש.';return}
  try{$uri=[Uri]$serverBox.Text;if($uri.Scheme -notin @('ws','wss')){throw 'כתובת השרת חייבת להתחיל ב־ws:// או wss://'};$script:recvText.SetLength(0);$script:pendingMove=$null;$script:outbox.Clear();$script:sendTask=$null;$script:ws=[Net.WebSockets.ClientWebSocket]::new();$script:connectClock=[Diagnostics.Stopwatch]::StartNew();$script:connectTask=$script:ws.ConnectAsync($uri,[Threading.CancellationToken]::None);$status.Text='מתחבר לשרת. זה עשוי להימשך עד דקה.';$connect.Enabled=$false;$disconnect.Enabled=$true;$consent.Enabled=$false;$inputTimer.Start()}catch{$status.Text='החיבור נכשל: '+$_.Exception.Message;if($script:ws){$script:ws.Dispose();$script:ws=$null}}
})
$approveButton.Add_Click({if($script:operatorPresent){$script:approvedId=$script:operatorId;Send-Message @{type='approve';operatorId=$script:operatorId};$approveButton.Enabled=$false;$status.Text='אישרת שיתוף ושליטה זמניים.'}})
$disconnect.Add_Click({Stop-Session 'נותקת. לא מתבצע שיתוף או שליטה.'})
$form.Add_FormClosing({if($script:ws){Stop-Session 'נותקת.'}})
[void]$form.ShowDialog()

