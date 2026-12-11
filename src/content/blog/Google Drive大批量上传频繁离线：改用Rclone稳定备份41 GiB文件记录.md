---
title: "Google Drive 网页端批量上传老断流？改用 Rclone 稳定传完 41 GiB 的记录"
description: "把 MacBook Air 本地 40 多 GiB 数据转移到 Google Drive 时，网页端频繁提示离线暂停，换光猫 Wi-Fi 和手机热点依然复现。最后切到 Rclone，配合 Google OAuth 个人模式、限速 5 MiB/s 和并发控制，2 小时 51 分钟零报错传完 41.286 GiB，顺手记下配置、校验和批量清理误传文件的实操。"
pubDate: "2026-12-11"
tags: ["Rclone", "Google Drive", "macOS", "OAuth", "文件备份", "网络排查"]
categories: ["自动化"]
---

准备把 MacBook Air 本地一批 40 多 GiB、300 多个文件转移到 Google Drive 做备份。

本来觉得直接拖进网页端等它传完就行了，结果刚传一会儿，页面就开始反复弹：

> 您处于离线状态，可能无法使用部分功能。

右下角的上传进度跟着变成“上传已暂停（离线）”，等一阵子网络恢复又自己继续，再传一会儿又离线，如此循环。虽然硬熬着最后也能蹭完，但几十 GB 的东西这么断断续续，心里完全没底，也不敢确定会不会传到一半直接漏文件。最后干脆弃了网页端，换 Rclone 走 API 传。

## 先排查了一圈，应该不只是路由器的问题

出问题后我按平时排障的习惯做了点对照，环境是 macOS + 联通家庭宽带 + 代理网络：

- 平时正常刷 Google Drive、传几个小文件完全没毛病，一到几百个文件持续大流量上传就开始频繁提示离线；
- 家庭宽带传的时候，路由器还闪过一次黄灯，我切去连光猫自带的 Wi-Fi，还是会出现网页打不开的情况；
- 索性切到手机热点试了一把，结果批量上传一会儿后，Google Drive 照样会短暂提示离线。

既然连手机热点都能复现，就不能简单甩锅给家里路由器或者光猫了（当然路由黄灯和光猫 Wi-Fi 断网说明本地设备或运营商线路也不能完全排除）。结合现象来看，更像是几件事叠在了一起：批量上传把有限的上行带宽彻底打满，引发缓冲膨胀（Bufferbloat）让网络延迟飙高，或者代理节点/客户端在持续满载上行下出现连接异常，导致心跳请求超时；Google Drive 网页端又没法手动限速和调并发，一超时就直接判定离线暂停，等上行压力降下来再恢复，然后立刻重新打满：

```mermaid
flowchart LR
    A[网页端批量上传] --> B[持续打满上行带宽]
    B --> C[网络拥塞 / 代理连接异常]
    C --> D[请求超时 · 判定离线并暂停]
    D --> E[负载回落 · 连接恢复继续传]
    E --> B
```

声明一下，这只是根据现象推出来的猜测，并没有上抓包或者扒光猫日志去做单变量验证。不过对我来说当务之急是把文件稳稳传上去，而浏览器本身给不了任何传输控制参数，换命令行工具是最直接的解法。

## 为什么换 Rclone，以及 macOS 安装

[Rclone](https://rclone.org/) 是 Go 写的开源云存储命令行工具，Google Drive、OneDrive、S3、WebDAV 这些都支持。对比浏览器，它最实用的是能把传输的“油门和方向盘”交还给用户：总带宽上限、文件并发数、分块大小、失败重试策略、完整日志、增量复制以及事后哈希校验都可以自己配，还能直接放终端后台跑。

macOS 上用 Homebrew 装一行就行：

```bash
brew install rclone
rclone version
```

我装到的版本是 `rclone v1.76.0`。安装末尾 Homebrew 会给一段提示：

```text
Homebrew's installation does not include the
mount subcommand on macOS which depends on FUSE,
use nfsmount instead.
```

这只影响把云盘挂载成本地磁盘的 `mount` 命令，常规的上传、下载、校验和管理完全不受影响。

## 配置 Google Drive OAuth（2026 年别再跳 Client ID 了）

以前网上很多老教程在 `rclone config` 这一步都会教人直接回车跳过 `client_id` 和 `client_secret`，蹭 Rclone 官方自带的公共客户端。但现在配 Google Drive 时，终端会明确弹一行警告：

```text
The shared client_id is being retired
and will stop working during 2026,
so creating your own is now strongly recommended.
```

公共 Client ID 2026 年内就会停用，与其过两天失效再折腾，不如直接自己建一个。

现在 Google Auth Platform 提供了 **Personal Mode（个人模式）**，专门给只供自己用的脚本或桌面工具准备，不需要把应用提交给 Google 做公开审核，省事很多。

1. 打开 [Google Auth Platform 个人模式页面](https://console.cloud.google.com/auth/overview/personal)，新建一个 Google Cloud 项目，应用类型选**桌面应用**，客户端名称随便起一个（比如 `rclone-drive`），“用于 AI 赋能的智能体”不要勾选，同意用户数据政策后就能拿到属于自己的 `Client ID` 和 `Client Secret`。
2. 打开 [Google Drive API 控制台](https://console.cloud.google.com/apis/library/drive.googleapis.com)，切到刚才新建的项目，确认 Google Drive API 已经启用。
3. 回到终端执行 `rclone config`，按提示新建一个叫 `gdrive`、类型为 `drive` 的 Remote：
   - `client_id` 和 `client_secret` 填刚才自己生成的；
   - `scope` 选 `1`（完整文件访问权限，个人备份管理最省心）；
   - `service_account_file` 留空，高级配置选 `n`，自动用浏览器授权选 `y`，`Shared Drive` 选 `n`。

随后会自动拉起浏览器完成 Google 账号授权，终端出现 `NOTICE: Got code` 就成了。用下面三条命令顺手验一下：

```bash
rclone lsd gdrive:      # 看看根目录文件夹
rclone about gdrive:    # 看看云盘配额有没有读到
rclone config file      # 记住配置文件路径
```

注意 `Client Secret` 和 `rclone config file` 对应的配置文件里都存着授权凭据，千万别写进博客、提交到 Git 或者在截图里漏出来。

## 限速调参和 41 GiB 实测结果

为了防着刚切到 Rclone 就把上行再次打爆，我先用一套很保守的参数探了探路：2 个文件并发、32 MiB 分块、总限速 2 MiB/s。跑了一小会儿发现非常稳，但 40 多 GiB 按 2 MiB/s 传得熬将近六个小时，于是把并发拉到 4、分块调到 64 MiB、总限速提到 5 MiB/s：

```bash
caffeinate -i rclone copy "$HOME/Downloads" "gdrive:20261210" \
  --transfers 4 \
  --checkers 8 \
  --drive-chunk-size 64M \
  --bwlimit 5M \
  --retries 20 \
  --low-level-retries 30 \
  --retries-sleep 10s \
  --create-empty-src-dirs \
  --log-file "$HOME/rclone-upload.log" \
  --log-level INFO \
  -P
```

挑几个容易踩坑或值得留意的参数说一下：

- `copy` 只做增量复制，不会去删目标目录里原本已经存在的文件；加上 `--create-empty-src-dirs` 可以把源目录里的空文件夹也同步过去。
- `--bwlimit 5M` 限制的是**总上传速率 5 MiB/s**（折合纯数据带宽约 41.94 Mbps，不含协议开销），不是单线程各跑 5M。
- `--drive-chunk-size 64M` 会直接影响内存占用，4 个并发上传光分块缓冲就要吃掉大约 256 MiB 内存，不是越大越好，按自己机器内存和网络抖动情况折中就行。
- `--retries 20`、`--low-level-retries 30` 和 `--retries-sleep 10s` 用来扛偶尔的网络波动，配合 `--log-file` 留一份日志方便事后复查。
- 命令前面套了个 `caffeinate -i`，防止 macOS 传到一半自己进空闲休眠。

### 实际跑下来的数据

跑了大概 12 分钟时看了一眼进度，速度基本贴着 5 MiB/s 上限在走：

```text
Transferred: 3.026 GiB / 41.286 GiB, 7%
Speed:       4.829 MiB/s
ETA:         2h15m12s
Checks:      3 / 3, 100%
Transferred: 66 / 317, 21%
Elapsed:     12m33.4s
```

我是 2026 年 12 月 10 日晚上 23:13 左右挂上去的，到 12 月 11 日凌晨 02:04:58 全部跑完：

```text
2026/12/11 02:04:58 INFO :
Transferred: 41.286 GiB / 41.286 GiB, 100%, 1.764 MiB/s, ETA 0s
Checks:      3 / 3, 100%, Listed 325
Transferred: 317 / 317, 100%
Elapsed time: 2h51m7.6s
```

这里有个小细节：收尾打印的 `1.764 MiB/s` 是任务临近结束那会儿的瞬时速率，不是全程均速。拿总数据量 `41.286 GiB` 除以总耗时 `2h51m7.6s` 算一下，**全程平均上传速率大约是 4.12 MiB/s（约 34.5 Mbps）**，跑到了 5 MiB/s 限速上限的 82% 左右。如果纯按理论满速 5 MiB/s 算大概是 2 小时 21 分钟，多出来的半小时主要是三百多个文件的 API 交互、分块收尾和检查开销，完全在预期内。

传完后顺手查了两件事。先看云端目录实际容量：

```bash
rclone size gdrive:20261210
# Total objects: 320
# Total size: 41.593 GiB (44660259693 Byte)
```

目标目录里有 320 个文件，比这次传输的 317 个多出 3 个，应该是之前试传时已经落在里面的旧文件。

再把日志里的常见断流和报错关键词全扫了一遍：

```bash
grep -Ei 'ERROR|timeout|connection reset|unexpected EOF|retry|failed' "$HOME/rclone-upload.log"
```

结果没有任何输出。当然，INFO 级别日志没报错不代表底层网络绝对没有过任何瞬时抖动，但跟前面网页端动不动离线暂停比起来，稳定性完全不是一个量级。

如果要进一步确认本地和云端文件没有损坏或遗漏，可以补跑一条单向哈希校验（不会删除或重传文件）：

```bash
rclone check "$HOME/Downloads" "gdrive:20261210" \
  --one-way \
  --checkers 8 \
  -P
```

`--one-way` 的意思是只校验源目录里的文件是不是都完好存在于目标目录，不因为目标目录多出那 3 个旧文件而报错，理想输出是 `0 differences found`。写这篇记录时我刚查完容量和日志，这条校验还没留实测结果，大批量备份完还是建议顺手跑一遍更踏实。

## 顺手清理之前网页端误传到根目录的文件

前面用网页端折腾时出了个小插曲：有两百多个文件被直接传进了 Google Drive 根目录，散得到处都是。好在 Rclone 不光能传文件，拿来做精准批量清理也很顺手。

Rclone 默认按修改时间看文件，想查刚传上来的东西得加上 `--drive-use-created-date`（注意：如果是覆盖已有文件，云端原始创建时间可能不会变）：

```bash
rclone lsf gdrive: \
  --drive-use-created-date \
  --format "tsp" \
  | sort -r
```

`t`、`s`、`p` 分别是时间、字节大小和路径。查了一下，12 月 10 日凌晨到早上根目录一共多出 249 条记录（248 个文件和 1 个文件夹）。为了不动目标备份目录，我按日期时间段把根目录里的纯文件筛出来导出成名单：

```bash
rclone lsf gdrive: \
  --files-only \
  --drive-use-created-date \
  --format "tsp" \
  | grep -E '^2026-12-10 0[0-7]:' \
  | cut -d ';' -f3- \
  > "$HOME/gdrive-delete-list.txt"

cat "$HOME/gdrive-delete-list.txt"
wc -l "$HOME/gdrive-delete-list.txt"
```

正式删之前一定要先加 `--dry-run` 演练一遍，同时显式带上 `--max-depth 1` 锁死根目录、`--drive-use-trash=true` 进回收站留后路：

```bash
rclone delete gdrive: \
  --max-depth 1 \
  --files-from-raw "$HOME/gdrive-delete-list.txt" \
  --drive-use-trash=true \
  --dry-run \
  -v
```

确认打印出来的待删清单完全没问题，再去掉 `--dry-run` 执行。这里有个 Google Drive 特有的坑得留神：**它允许同一个目录下存在多个同名文件**。如果刚好遇到同名文件，仅靠路径名单无法精确区分删的是哪一个，这种情况下最好先查清楚文件 ID 再动手，千万别直接永久删除。

## macOS 长时间挂机防休眠的一点补充

传几十上百 GB 往往要跑好几个小时，除了在命令前套 `caffeinate -i`，也可以单独开个终端挂着 `caffeinate -is`（`-s` 在插电时阻止系统睡眠）。如果是 MacBook 外接显示器合盖用，可以顺手去「系统设置 → 电池 → 选项」里打开“使用电源适配器供电且显示器关闭时防止自动睡眠”。息屏不代表系统必须休眠，没必要为了挂机传文件让屏幕亮一整晚；不过 `caffeinate` 也拦不住所有由合盖或拔掉外设触发的系统休眠，合盖挂机时保持电源和外接显示器接稳就行。

## 最后

这次从网页端切到 Rclone，因为同时换了工具、把速度限在 5 MiB/s、并发压到了 4，严谨来说其实没法反推出网页端频繁离线的唯一根因——真想刨根问底，还得单独给浏览器限速、换代理节点、查光猫日志做几组控制变量测试。

不过站在解决实际问题的角度，Rclone 确实把大批量上传最让人头疼的“黑盒、无控制、掉线没日志”全解决了。大文件多批次备份时，稳稳跑完通常比追求瞬时飙到满速省心得多。后面要是再做定期云盘备份或迁移，直接基于这套命令写个脚本接着用就行了。

### 参考资料

- [Rclone 官方文档](https://rclone.org/docs/)
- [Rclone Google Drive Backend & 自建 Client ID 说明](https://rclone.org/drive/#making-your-own-client-id)
- [Google Auth Platform 个人模式](https://console.cloud.google.com/auth/overview/personal)
- [Google Drive API 控制台](https://console.cloud.google.com/apis/library/drive.googleapis.com)
