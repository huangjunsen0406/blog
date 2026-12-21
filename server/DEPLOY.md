# 1H2G 服务器部署指南（Twikoo 评论 + 自建访问量/阅读量统计）

整套服务采用 **Node 裸跑（不装 Docker）+ 宝塔 Nginx 同源反代**，合计内存占用约 **80～100 MB**，全站零海外外链。

- **Twikoo 后端**：`127.0.0.1:8080` → Nginx 反代 `https://junsen.online/api/twikoo`（内置 LokiJS 文件库，无需 MongoDB）
- **访问量/阅读量服务**：`127.0.0.1:8081` → Nginx 反代 `https://junsen.online/api/stats`（零外部 npm 依赖，原子落盘 JSON，已内置不蒜子历史底数 UV `15824` / PV `23305`）

---

## 第一步：导出原有 Twikoo 评论数据（务必先做）

1. 打开博客任意一篇带评论的文章，点击评论区右上角 **小齿轮** 登录原 `twikoo.junsen.online` 管理面板；
2. 进入 **配置管理 → 导入导出**，导出评论数据（JSON 文件）和配置备份到本地。

---

## 第二步：把 `server/` 传到 1H2G 服务器并安装启动

> 环境要求：服务器需要 **Node.js >= 20**（Twikoo 2.0 要求 Node 20+）和 **PM2**（或用宝塔面板自带的 Node 项目管理）。

1. 在本地把 `server/` 同步到服务器 `/www/wwwroot/blog-services`（替换你的 SSH 地址）：
   ```bash
   rsync -avz --exclude='node_modules' --exclude='data' ./server/ root@你的1H2G服务器IP:/www/wwwroot/blog-services/
   ```

2. SSH 登录 1H2G 服务器，安装 Twikoo 依赖并启动双服务：
   ```bash
   # 检查 Node 版本（需 >= 20）
   node -v

   # 装 Twikoo（统计服务零依赖，无需 npm install）
   cd /www/wwwroot/blog-services/twikoo
   npm install --omit=dev --registry=https://registry.npmmirror.com

   # 确认 PM2 已安装（若未安装：npm i -g pm2 --registry=https://registry.npmmirror.com）
   cd /www/wwwroot/blog-services
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup   # 按终端提示复制执行一行命令，保证服务器重启自动拉起
   ```

3. 本机自检两个端口是否正常：
   ```bash
   curl -s http://127.0.0.1:8080/
   # 应看到：{"code":100,"message":"Twikoo 云函数运行正常...","version":"2.0.20"}

   curl -s http://127.0.0.1:8081/health
   # 应看到：{"ok":true,"uptime":...,"site_uv":15824,"site_pv":23305}
   ```

---

## 第三步：配置宝塔 Nginx 同源反代

1. 打开宝塔面板 → **网站** → 点击 `junsen.online` → **配置文件**；
2. 把 `server/nginx-blog-api.conf` 里的 4 个 `location` 块粘贴到 `server { ... }` 里面（放在静态规则之前），保存并重载 Nginx；
3. 在自己电脑上验证公网同源接口：
   ```bash
   curl -s https://junsen.online/api/twikoo
   curl -s "https://junsen.online/api/stats?path=/blog/hello-world/"
   ```
   两个都能秒回 JSON 就说明服务端完全通了。

---

## 第四步：推送博客代码 & 导入历史评论

1. 在本地 `git push origin main`，等待 GitHub Actions 自动构建并 `rsync` 到 1H2G；
2. 刷新任意一篇博客文章：
   - 底部访客数/总访问量与文章阅读量应秒出且不再出现 `-`；
   - 评论区首次初始化会提示设置管理员密码，设置后进入 **配置管理 → 导入导出**，选择来源为 **Twikoo** 导入第一步导出的 JSON 即可恢复全部历史评论，再把邮件通知等配置填回去。

---

## 备份与运维

- **Twikoo 数据位置**：`/www/wwwroot/blog-services/twikoo/data/`
- **统计数据位置**：`/www/wwwroot/blog-services/stats/data/stats.json`（纯文本 JSON，随时可手动微调单篇阅读量或历史底数，改完 `pm2 restart blog-stats` 生效）
- 建议在宝塔 **计划任务** 里加一个每周打包备份 `/www/wwwroot/blog-services` 下的两个 `data/` 目录。
