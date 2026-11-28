---
title: "把 Astro 博客迁回国内 1H2G 服务器的折腾记录"
description: "从早期的国内宝塔 Webhook 拉取，到搬去 Vercel 却频频遇到不开梯子打不开，再到迁回国内 1H2G（GitHub Actions + rsync 增量推宝塔）。讲清楚 Vercel 与 Cloudflare 代理在国内的去程/回程线路坑，并顺手复盘这次迁移遇到的 403、20MB 重复字体和 KaTeX 外链问题。"
pubDate: "2026-11-28"
tags: ["Astro", "宝塔", "GitHub Actions", "rsync", "Nginx", "Vercel", "Cloudflare"]
categories: ["自动化", "工程架构"]
---

这个博客的托管方式前后绕了一大圈：最早放在国内服务器，中途搬去了 Vercel，今天又重新迁回了国内的 **1H2G** 宝塔轻量云。

手里这台 1H2G 还有好几年到期，域名之前也早备过案。绕回原点之后回过头看，其实每一步都是被上一个阶段的真实痛点推着走的。

## 为什么绕了一圈又迁回国内？

最早在 2023 年，我写过一篇[宝塔使用 Webhook 同步 GitHub 代码](/blog/宝塔使用webhook同步github代码)，当时就是把站放在国内服务器上，靠 GitHub 触发宝塔 Webhook，让服务器去 `git pull`。用了一阵子挺别扭的——**国内服务器反向拉 GitHub 经常超时断流**；而且如果不在外面先编译好，直接在 1H2G 上跑 Astro + Sharp + Mermaid 构建，内存瞬间就会顶满甚至 OOM。

后来为了图省事，我把博客直接扔到了 **Vercel** 上，域名 DNS 托管在 Cloudflare。Vercel 确实爽，`git push` 自动构建上线，完全不用管服务器。

但用了一段时间，陆陆续续有朋友和读者跟我说：**“你博客怎么打不开？”**  
我自己电脑常年开着代理，打开永远秒开，一关梯子实测才发现——不是服务挂了，是**在国内直连 Vercel 经常白屏、转圈直到超时，不开梯子根本看不了**。

### Vercel（以及 Cloudflare 代理）在国内的去程与回程坑

很多人觉得“Vercel 有全球 CDN，不至于连个静态博客都打不开”，但落到国内普通家宽的实际网络路径上，问题主要卡在**入口阻断**和**去程/回程线路**两件事上：

- **入口 IP 阻断与污染**：Vercel 给自定义域名分配的海外共享 Anycast IP（常见像 `76.76.21.21` 这一类，以及 `*.vercel-dns.com`）在国内经常遇到 DNS 污染、TCP 连接被重置（RST）或直接丢包。不同地区、不同运营商表现极不稳定，不开梯子基本靠抽奖。
- **去程（国内访客 → 海外边缘节点）**：普通家宽（电信 163、联通 4837 等）出境走国际出口，免费版 Anycast 经常把大陆流量调度到美西、日本、新加坡甚至绕道欧洲，晚高峰出口一堵，单程延迟就飙到 200~350ms 以上，光是 TCP + TLS 握手来回几趟就要耗掉一两秒。
- **回程（海外边缘节点 → 国内访客）**：Vercel 和 Cloudflare 免费版面向中国大陆**都没有 CN2 GIA / 9929 这类优化回国线路**，回程走普通公网 BGP 回到国内骨干网国际入口。晚高峰一旦丢包，TCP 就会反复重传卡死——再叠上我博客里原本还有个 10MB 的完整字体和 jsDelivr 外链，没开梯子的访客基本只能盯着白屏发呆。

更离谱的是另一种容易踩的坑：**如果把源站迁回国内 1H2G 了，但 Cloudflare DNS 里忘了关橙色小黄云（已代理）**，流量会直接绕两圈国际出口——访客先出国到海外 CF 节点，CF 再跨境回源入站打到你国内 1H2G，1H2G 出站回海外 CF，CF 再跨境回国还给访客。

把这三种访问链路的出入站和去回程画出来，一眼就看明白了：

```mermaid
flowchart TB
    subgraph S1["① Vercel 托管（国内免梯经常打不开）"]
        U1["国内访客（电信 163 / 联通 4837 等）"]
        V1["Vercel 海外 Anycast 边缘节点"]
        U1 -->|"去程：出境绕美西/日新（易丢包或被 RST）"| V1
        V1 -->|"回程：普通 BGP 回国（晚高峰高延迟重传）"| U1
    end

    subgraph S2["② 国内 1H2G + CF 橙色小黄云（最亏：两次跨境）"]
        U2["国内访客"]
        CF2["Cloudflare 海外边缘节点"]
        CN2["国内 1H2G 宝塔 Nginx"]
        U2 -->|"出境去程"| CF2
        CF2 -->|"跨境入站回源（日志全是 CF IP）"| CN2
        CN2 -->|"出站回 CF"| CF2
        CF2 -->|"再次跨境回程"| U2
    end

    subgraph S3["③ 最终方案：国内 1H2G + CF 灰色仅 DNS（纯国内直连）"]
        U3["国内访客"]
        CN3["国内 1H2G 宝塔 Nginx"]
        U3 -->|"去程入站：国内骨干网直连（20~50ms）"| CN3
        CN3 -->|"回程出站：国内骨干网直返，不走国际出口"| U3
    end
```

所以这次干脆把三代方案取长补短，直接定了最终形态：**构建留在 GitHub Actions，产物通过 SSH + `rsync` 主动推回国内 1H2G 宝塔 Nginx，Cloudflare 只做灰云纯 DNS 解析**。

| 方案阶段 | 构建 / 同步方式 | 国内免梯访问 | 1H2G 服务器压力 | 主要痛点 / 现状 |
| :--- | :--- | :--- | :--- | :--- |
| **早期：国内宝塔 + Webhook** | 服务器反向 `git pull`（+ 本地或提前编译） | 稳定直连 | 高（1H2G 本地构建易 OOM） | 国内机拉 GitHub 常超时，维护别扭 |
| **中期：Vercel 托管** | GitHub 联动全自动构建 | 极不稳（常需开梯子） | 无 | 海外去/回程绕路 + 共享 IP 易阻断 |
| **现在：国内 1H2G + Actions `rsync`** | GitHub Actions 构建完主动 `rsync` 推送 | 稳定直连（20~50ms） | 极低（Nginx 仅占 ~20–30MB） | 兼顾自动构建与国内免梯直连 |

现在的完整发布链路很清爽，评论（Twikoo）这次先不动，继续挂在原来的子域名上，互不干扰：

```mermaid
flowchart LR
    A["本地写 Markdown"] --> B["git push main"]
    B --> C["GitHub Actions (Ubuntu)"]
    C -->|"pnpm 9 + astro build"| D["生成纯静态 dist/"]
    D -->|"SSH + rsync -azc --delete"| E["国内 1H2G 宝塔 /dist"]
    E --> F["Nginx 静态托管"]
```

下面顺着今天实际操作的顺序记一遍，截图里的 IP 和其他子域名都已经打码。

---

## 宝塔建目录 + 配 SSH 密钥

先避个坑：**不用去宝塔软件商店装那个收费的「宝塔数据同步工具（Rsync）」**，直接用 Linux 自带的免费 `rsync`，走原本的 SSH 端口就行。

在宝塔终端里先装一下 `rsync`（精简镜像默认可能没有）：

```bash
# Ubuntu / Debian
apt update && apt install -y rsync

# CentOS / Rocky / OpenCloudOS / Alibaba Cloud Linux
yum install -y rsync
```

宝塔新建站点默认会在根目录放一个带只读锁的 `.user.ini`（防跨站用）和申请证书用的 `.well-known`。要是直接往根目录 `rsync --delete`，删到 `.user.ini` 会直接报错中断，所以我单独建了个 `/dist` 子目录来放静态产物：

```bash
mkdir -p /www/wwwroot/junsen.online/dist
```

建完在宝塔文件管理里长这样，和默认的 `.user.ini`、`.well-known` 隔开了：

![宝塔文件管理中的站点目录结构](./images/migrate-to-cn-server/bt-01-dir-structure.jpg)

接着在宝塔的站点设置 → 网站目录里，把「网站目录」改到 `/www/wwwroot/junsen.online/dist`（运行目录保持 `/`），再顺手把 Let's Encrypt 证书签了、强制 HTTPS 打开：

![宝塔站点设置中将网站目录指向 dist](./images/migrate-to-cn-server/bt-02-site-directory.jpg)

然后在宝塔终端生成一对专门给 GitHub Actions 用的 SSH 密钥：

```bash
ssh-keygen -t ed25519 -C "github-actions-blog" -f ~/.ssh/github_blog_deploy -N ""
cat ~/.ssh/github_blog_deploy.pub >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
cat ~/.ssh/github_blog_deploy
```

把最后输出的整段私钥复制出来，去 GitHub 仓库的 **Settings → Secrets and variables → Actions** 里填上。注意选下面绿色的 **Repository secrets**，别填到上面 Environment secrets 里去了：

![选择 Repository secrets](./images/migrate-to-cn-server/01-github-secrets-entry.png)

一共填 4 个：`SERVER_HOST`（服务器 IP）、`SERVER_PORT`（SSH 端口）、`SERVER_USER`（登录用户）、`SERVER_SSH_KEY`（完整私钥）：

![配置好 4 个部署用的 Repository secrets](./images/migrate-to-cn-server/02-github-secrets-configured.png)

---

## 写 GitHub Actions 和宝塔 Nginx 缓存

仓库里新建 `.github/workflows/deploy.yml`：

```yaml
name: Deploy Blog to BT Server

on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency:
  group: deploy-blog
  cancel-in-progress: false

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 9

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm

      - name: Install dependencies
        run: pnpm install --frozen-lockfile

      - name: Build site
        run: pnpm build

      - name: Deploy to BT server via rsync
        env:
          SSH_KEY: ${{ secrets.SERVER_SSH_KEY }}
          SERVER_HOST: ${{ secrets.SERVER_HOST }}
          SERVER_PORT: ${{ secrets.SERVER_PORT }}
          SERVER_USER: ${{ secrets.SERVER_USER }}
          REMOTE_DIR: /www/wwwroot/junsen.online/dist
        run: |
          set -euo pipefail
          PORT="${SERVER_PORT:-22}"

          mkdir -p ~/.ssh
          printf "%s\n" "$SSH_KEY" > ~/.ssh/deploy_key
          chmod 600 ~/.ssh/deploy_key

          SSH_OPTS="-p $PORT -i ~/.ssh/deploy_key -o StrictHostKeyChecking=no -o ServerAliveInterval=30"

          ssh $SSH_OPTS "$SERVER_USER@$SERVER_HOST" "mkdir -p $REMOTE_DIR"

          rsync -azc --delete --stats \
            --exclude='.user.ini' \
            --exclude='.well-known' \
            --chmod=Du=rwx,Dg=rx,Do=rx,Fu=rw,Fg=r,Fo=r \
            -e "ssh $SSH_OPTS" \
            dist/ "$SERVER_USER@$SERVER_HOST:$REMOTE_DIR/"
```

这里有几个小细节顺手处理了：`pnpm` 锁定 `version: 9` 避免 pnpm 10+ 默认拦掉 `sharp` 的构建脚本；`--chmod` 显式给足 `755 / 644` 防止宝塔的 `www` 用户读不到文件；`--exclude='.user.ini'` 也是必须的，因为宝塔改完网站目录后会在 `/dist` 里重新生成一个 `.user.ini`。

顺便在宝塔站点配置文件里给 `/_astro/` 和字体加了 1 年缓存：

```nginx
# 注意带 ^~，不然会被宝塔默认自带的 location ~ .*\.(js|css)?$ 抢走匹配
location ^~ /_astro/ {
    expires 1y;
    add_header Cache-Control "public, immutable";
}

location ~* \.(woff2|woff|ttf)$ {
    expires 1y;
    add_header Cache-Control "public, immutable";
}
```

---

## 首页开了，点别的页面全 403

workflow 刚推上去没两分钟，我忍不住先刷了下博客：首页正常出来了，结果点顶栏的博客、分类、标签、归档、关于，清一色 **403 Forbidden**。

![首页正常打开，但顶栏其他页面全都报错](./images/migrate-to-cn-server/03-homepage-nav-403-check.png)

![子页面返回 Nginx 403 Forbidden](./images/migrate-to-cn-server/04-nginx-403-forbidden.png)

第一反应以为是 Nginx 配置写错了，去终端翻了下错误日志 `/www/wwwlogs/junsen.online.error.log`：

```text
[error] open() "/www/wwwroot/junsen.online/dist/_astro/fonts/84655f4630e33fa8.ttf" failed (2: No such file or directory)
[error] directory index of "/www/wwwroot/junsen.online/dist/blog/" is forbidden
```

又 `ls` 看了眼 `/www/wwwroot/junsen.online/dist/blog`，发现里面的子文件夹全在，唯独 `index.html` 没影。切回 GitHub Actions 一看才反应过来——**`rsync` 那个黄圈还在转呢，压根就没传完**。

![GitHub Actions 的 rsync 步骤还在传输中](./images/migrate-to-cn-server/05-actions-rsync-in-progress.png)

`rsync` 首次全量同步会先把目录建好再一个个往里传文件，当时正卡着传 `_astro/` 里的大文件，还没轮到 `blog/index.html`，Nginx 看到空目录自然直接报 403。另外日志里那句 `Warning: Permanently added '***' (ED25519) to the list of known hosts.` 不是报错，只是临时机首次连 SSH 的正常提示。

硬着头皮等了快 10 分钟终于变绿，再刷新全站就都通了：

![首次全量同步完成，花了 9 分 57 秒](./images/migrate-to-cn-server/06-actions-first-deploy-done.jpg)

---

## 查了下为啥这么慢，顺手治掉几个历史遗留

第一次传了 9 分 57 秒实在太慢了，跑了句 `du -sh dist/*` 一看整个 `dist` 有 **32MB**，其中 `dist/_astro` 独占 **26MB**。把里面的文件按大小一排，前两名直接看乐了：

```text
10M  dist/_astro/fonts/d9bfd20ee9f0aaa7.ttf
10M  dist/_astro/LXGWZhenKai-Regular.CY-qYXpc.ttf
480K dist/_astro/mermaid.core.DVSwFk1m.js
432K dist/_astro/cytoscape.esm.DtBltrT8.js
```

全站所有文章、图片、JS 加起来其实才 12MB，光那份 10MB 的「霞鹜臻楷」就被我重复打包了两份——`astro.config.mjs` 的 `experimental.fonts` 打了一份，`global.css` 里的 `@font-face` 又打了一份。放 1H2G 这种小水管上，访客首屏硬拉 10MB 完整 `.ttf` 肯定卡死。

但我还是想保留霞鹜臻楷，就把重复配置都删了，改用 `cn-font-split` 把它切成了按需加载的 `.woff2` 分片丢进 `public/fonts/lxgw/`：

```bash
npx -y cn-font-split \
  -i src/assets/fonts/LXGWZhenKai-Regular.ttf \
  -o public/fonts/lxgw \
  --css.fontFamily LXGWZhenKai \
  --testHtml false \
  --reporter false
```

不到一秒钟就切好了 202 个几十 KB 的 `.woff2` 切片，带 `font-display: swap`。在 `BaseHead.astro` 里 `<link rel="stylesheet" href="/fonts/lxgw/result.css" />` 引一下，`global.css` 留好回退字体就行：

```css
@theme inline {
  --font-lxgw: "LXGWZhenKai", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif;
}
```

重新 `pnpm build`，`dist/_astro/` 直接从 26MB 掉到了 7.1MB。访客打开页面只会按当前页用到的字拉取几百 KB 切片，配着 Nginx 一年缓存，小带宽也能秒开。

顺手又清了两个尾巴：

- **`BlogPost.astro` 里还挂着一条 jsDelivr 的 KaTeX CSS**：国内 jsDelivr 一抽风整篇文章就会卡住渲染，直接 `pnpm add katex` 然后 `import 'katex/dist/katex.min.css'` 本地打包进去。
- **把 Cloudflare 小黄云关了**：前面看 Nginx 错误日志时发现入站 `client` IP 全是 `172.68.x.x`、`162.158.x.x`，正是上面画的第二种“两次跨境绕路”情况——主域名在 Cloudflare 里还开着橙色代理。去 CF DNS 里把 `junsen.online` 点成灰色的「仅 DNS」，国内去程和回程才算真正直连 1H2G：

![Cloudflare DNS 中将主域名切为灰色仅 DNS](./images/migrate-to-cn-server/07-cloudflare-dns-masked.png)

| 优化项 | 迁移前 / 首次同步 | 改完之后 |
| :--- | :--- | :--- |
| `dist/_astro/` 体积 | **26MB**（两份 10MB 重复 `.ttf`） | **7.1MB**（去重，无冗余 `.ttf`） |
| 访客首屏字体下载 | 强拉 **10MB** 完整 `.ttf` | 按页拉取 **~200–400KB** `.woff2` 切片 |
| KaTeX 样式来源 | `cdn.jsdelivr.net`（海外阻塞） | 本地打包进 `dist/_astro/` |
| 后续发布同步耗时 | 首次全量 32MB 花了 9 分 57 秒 | `rsync -azc` 内容跳过，仅传增量 HTML（~十几秒） |
| 国内访问路径 | Vercel 海外去回程 / CF 代理绕路 | CF 灰云仅 DNS，纯国内直连（20~50ms） |

最后给 `deploy.yml` 里的 `rsync` 补了个 `-c`（按内容哈希比对）。GitHub Actions 每次构建都会刷新所有文件的修改时间，加了 `-c` 之后，图片和那 202 个字体切片只要没改过就 0 字节跳过，以后写完新文章 `git push`，十几秒就能同步上线，不用再干等十分钟了。
