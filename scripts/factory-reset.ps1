<#
鲸鲸 · 恢复出厂（真正的「格式化」）

它会做这些事（顺序很重要）：
  1. 停掉所有进程（服务 / 桥接 / 守护）
  2. 把 data\ 和 config.json 备份到 backup\reset-时间戳\（万一还想找回 Key / 聊天记录）
  3. 删掉：data\（聊天记忆、API Key、人设调教、PAUSED、媒体缓存）、config.json（主人名单 / 令牌 / 各项设置）、
     wechatauto_db\、wechatauto_logs\、debug.log
  4. 用 config\config.example.json 重建 config.json —— 跟刚解压时一模一样
  5. 重新启动服务（-NoStart 可跳过；桥接由启动器拉起）

注意：这不是「重启」，是**真的清空**。API Key、主人名单、聊天记忆、人设都会没。
可以先备份里捞回来：backup\reset-时间戳\

用法：
  在启动器「诊断」页点「重置全部」，或者：
  powershell -File scripts\factory-reset.ps1            # 交互确认
  powershell -File scripts\factory-reset.ps1 -Yes -NoStart   # 免确认、不重启（自检/测试用）
#>
param(
  [switch]$Yes,
  [switch]$NoStart
)

$utf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::OutputEncoding = $utf8 } catch { }
$OutputEncoding = $utf8

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $root) { $root = (Get-Location).Path }
$rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\')
$driveRoot = [IO.Path]::GetPathRoot($rootFull).TrimEnd('\')
if (-not $rootFull -or $rootFull -eq $driveRoot) {
  throw '重置目录异常：拒绝在磁盘根目录执行'
}
$example = Join-Path $root 'config\config.example.json'
if (-not (Test-Path -LiteralPath $example -PathType Leaf)) {
  throw '找不到 config\config.example.json，重置在删除任何数据前已取消'
}
try { Get-Content -LiteralPath $example -Raw -ErrorAction Stop | Out-Null }
catch { throw ('config\config.example.json 不可读，重置在删除任何数据前已取消：' + $_.Exception.Message) }
Set-Location $root

function Say($msg, $color = 'Gray') { Write-Host $msg -ForegroundColor $color }

Say ''
Say '  ============================================================' 'Cyan'
Say '    重置鲸鲸 —— 恢复出厂（会清空所有设置和记忆）' 'Cyan'
Say '  ============================================================' 'Cyan'
Say ''
Say '  会删除：' 'Yellow'
Say '    · data\            聊天记忆、API Key、人设调教、PAUSED、图片缓存' 'Yellow'
Say '    · config.json      主人名单、网关令牌、各项设置' 'Yellow'
Say '    · wechatauto_db\   微信数据库快照' 'Yellow'
Say '    · wechatauto_logs\ 桥接日志' 'Yellow'
Say ''
Say '  会保留：程序本体（src / runtime / examples ...），以及一份自动备份' 'Gray'
Say ''

if (-not $Yes) {
  $ans = Read-Host '确认要格式化吗？输入 RESET 继续（其它任意键取消）'
  if ($ans -ne 'RESET') {
    Say ''
    Say '  已取消，什么都没动。' 'Green'
    exit 1
  }
}

# ---------- 1) 停掉所有进程 ----------
Say ''
Say '[1/5] 停止服务与桥接…' 'Cyan'
$stopAll = Join-Path $PSScriptRoot 'stop-all.ps1'
if (Test-Path $stopAll) {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $stopAll -Quiet | Out-Null
  if ($LASTEXITCODE -ne 0) { throw '停止服务未完成，已取消重置，未删除任何数据' }
} else {
  throw '缺少停止脚本，无法安全重置，未删除任何数据'
}
Start-Sleep -Seconds 1

# stop-all 的进程枚举可能漏掉用相对 server.js 启动的系统 Node；数据锁的 pid 是最终守卫。
$lockFile = Join-Path $root 'data\.data.lock'
$guardFile = Join-Path $root 'data\.data.lock.recover'
if (Test-Path $guardFile) {
  throw ('数据目录仍在锁恢复状态，未执行重置：' + $guardFile)
}
if (Test-Path $lockFile) {
  try {
    $owner = Get-Content -LiteralPath $lockFile -Raw | ConvertFrom-Json
    if ($owner.version -ne 1 -or -not $owner.pid -or -not $owner.host) {
      throw '锁文件格式无效'
    }
    if ([string]$owner.host -ne [Environment]::MachineName) {
      throw '锁文件来自另一台主机'
    }
    $holder = Get-Process -Id ([int]$owner.pid) -ErrorAction SilentlyContinue
    if ($holder) {
      throw ('数据目录仍被 pid=' + $owner.pid + ' 的任务占用')
    }
  } catch {
    throw ('无法确认数据目录锁已释放，未执行重置：' + $_.Exception.Message)
  }
}

# ---------- 2) 备份 ----------
Say ''
Say '[2/5] 备份现有数据…' 'Cyan'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $root ('backup\reset-' + $stamp)
$backedUp = @()
$backupFailed = $false
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
foreach ($rel in @('data', 'config.json')) {
  $src = Join-Path $root $rel
  if (-not (Test-Path $src)) { continue }
  try {
    Copy-Item -LiteralPath $src -Destination (Join-Path $backupDir $rel) -Recurse -Force -ErrorAction Stop
    $backedUp += $rel
  } catch {
    $backupFailed = $true
    Say ('  ! 备份 ' + $rel + ' 失败：' + $_.Exception.Message) 'Yellow'
  }
}
if ($backupFailed) { throw '备份未完成，已取消重置，原数据完整保留' }
if ($backedUp.Count) {
  Say ('  已备份：' + ($backedUp -join '、')) 'Green'
  Say ('  位置：' + $backupDir) 'Gray'
} else {
  Say '  没有需要备份的东西（已经是干净的）' 'Gray'
  Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
}

# ---------- 3) 清空 ----------
Say ''
Say '[3/5] 清空所有设置与记忆…' 'Cyan'
$targets = @('data', 'config.json', 'wechatauto_db', 'wechatauto_logs', 'debug.log')
foreach ($rel in $targets) {
  $p = Join-Path $root $rel
  if (-not (Test-Path $p)) { continue }
  try {
    $safeRoot = [IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
    $safeTarget = [IO.Path]::GetFullPath($p)
    if (-not $safeTarget.StartsWith($safeRoot, [StringComparison]::OrdinalIgnoreCase)) { throw '删除目标超出项目目录' }
    Remove-Item -LiteralPath $p -Recurse -Force
    Say ('  · 已删除 ' + $rel) 'Gray'
  } catch {
    Say ('  ! 删除 ' + $rel + ' 失败：' + $_.Exception.Message) 'Yellow'
    throw ('重置未完成，后续删除已停止：' + $rel + '：' + $_.Exception.Message)
  }
}
# 顺手清掉运行中可能留下的临时文件（不动代码备份 *.bak-*）
foreach ($pat in @('wechatauto_ocr_tmp.png', '*.tmp')) {
  Get-ChildItem -Path $root -Filter $pat -File -ErrorAction SilentlyContinue | ForEach-Object {
    try {
      Remove-Item -LiteralPath $_.FullName -Force -ErrorAction Stop
      Say ('  · 已删除 ' + $_.Name) 'Gray'
    } catch {
      Say ('  ! 删除临时文件 ' + $_.Name + ' 失败：' + $_.Exception.Message) 'Yellow'
      throw ('重置未完成，后续删除已停止：' + $_.Name + '：' + $_.Exception.Message)
    }
  }
}

# ---------- 4) 从示例配置重建 ----------
Say ''
Say '[4/5] 用出厂配置重建 config.json…' 'Cyan'
$configPath = Join-Path $root 'data\config.json'
New-Item -ItemType Directory -Path (Split-Path -Parent $configPath) -Force | Out-Null
Copy-Item -LiteralPath $example -Destination $configPath -Force
Say '  · 已从 config\config.example.json 重建（主人名单为空、网关令牌为 change-me-*）' 'Green'
New-Item -ItemType Directory -Path (Join-Path $root 'data') -Force | Out-Null

# ---------- 5) 重启 ----------
Say ''
if ($NoStart) {
  Say '[5/5] 按 -NoStart 跳过启动' 'Cyan'
} else {
  Say '[5/5] 重新启动服务与桥接…' 'Cyan'
  Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', ('powershell -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $PSScriptRoot 'start.ps1') + '"') -WorkingDirectory $root -WindowStyle Hidden
  # 桥接不在这里拉：它归启动器 RuntimeSupervisor 管。
  Start-Sleep -Seconds 4
  $listen = @(Get-NetTCPConnection -LocalPort 8787 -State Listen -ErrorAction SilentlyContinue)
  if ($listen.Count) {
    Say '  · 服务已起来：http://127.0.0.1:8787' 'Green'
  } else {
    Say '  ! 服务好像没起来，运行 powershell -File scripts\start.ps1 看看报错' 'Yellow'
  }
}

Say ''
Say '  ============================================================' 'Green'
Say '    已恢复出厂：和刚解压时一样' 'Green'
Say '    · 需要重新填 API Key（启动器「设置」）' 'Gray'
Say '    · 主人名单为空：去启动器「诊断」查看自己的 wxid 后填回' 'Gray'
Say '    · 旧数据在 backup\reset-… 里，需要可以捞' 'Gray'
Say '  ============================================================' 'Green'
Say ''
