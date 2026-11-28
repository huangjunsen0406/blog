---
title: 'vite项目初始化基建'
description: '前端'
pubDate: '2024-02-21 01:51:00'
tags: ["前端", "Vite"]
categories: ["前端"]
---

每次用 Vite 起新项目，都要重新搭一遍 ESLint、Git 提交校验、多环境变量和路径别名。干脆把自己顺手的一套初始化基建记下来，后面开新坑直接照着抄就行。

## 一、配置 ESLint

安装 ESLint：

```bash
pnpm i -D eslint
```

规则配置有两种路线：嫌折腾直接用 `@antfu/eslint-config` 一步到位（也是我目前的主力方案，连 Prettier 一起省了），或者走官方向导自己配。

```bash
# 方案 1：推荐，使用集成好的扁平配置
pnpm i -D @antfu/eslint-config

# 方案 2：走 ESLint 官方交互式向导
npx eslint --init
```

### 方案 1：`@antfu/eslint-config`（推荐）

装完后在项目根目录建一个 `eslint.config.js` 就能直接跑：

```javascript
import antfu from '@antfu/eslint-config'

export default antfu({})
```

### 方案 2：`npx eslint --init` 手动初始化（可选）

如果项目需要自定义传统 `.eslintrc.cjs`，按交互提示一路选下来就行：

1. 检测类型选第二个 `To check syntax and find problems`（检查语法并发现问题）：

![image-20240220075859922](./images/vite-project-init/cjxore-2.png)

2. 模块类型选 `JavaScript modules (import/export)`：

![image-20240220080700457](./images/vite-project-init/dcgx0e-2.png)

3. 按实际项目选框架（Vue / React / None）：

![image-20240220080847042](./images/vite-project-init/ddcik6-2.png)

4. 是否使用 TypeScript：

![image-20240220080951098](./images/vite-project-init/ddyrnf-2.png)

5. 运行环境一般勾选 `Browser`：

![image-20240220081029606](./images/vite-project-init/defi6y-2.png)

6. 配置文件格式选 `JavaScript` 即可：

![image-20240220081125789](./images/vite-project-init/dezy1j-2.png)

7. 是否立刻安装相关依赖选 `Yes`，包管理器按项目选（如 pnpm）：

![image-20240220081248294](./images/vite-project-init/dfqdaq-2.png)

![image-20240220081400408](./images/vite-project-init/dgn0by-2.png)

跑完后根目录会生成 `.eslintrc.cjs`，后续规则都在里面调：

![image-20240220081552312](./images/vite-project-init/dhjk9n-2.png)

### 配套的 `.vscode/settings.json`

用 `@antfu/eslint-config` 时，建议把这份编辑器配置也提交进仓库：关掉 Prettier，统一交给 ESLint 在保存时自动修复，同时把样式类告警在编辑器里静默掉（不标满屏红波浪线，但保存时照样自动修好）。

```json
{
  // 启用 ESLint 扁平配置支持
  "eslint.experimental.useFlatConfig": true,

  // 禁用 Prettier，改由 ESLint 统一格式化
  "prettier.enable": false,
  "editor.formatOnSave": false,

  // 保存时自动修复
  "editor.codeActionsOnSave": {
    "source.fixAll.eslint": "explicit",
    "source.organizeImports": "never"
  },

  // 编辑器里静默样式类规则报错，但保存时仍自动修复
  "eslint.rules.customizations": [
    { "rule": "style/*", "severity": "off" },
    { "rule": "format/*", "severity": "off" },
    { "rule": "*-indent", "severity": "off" },
    { "rule": "*-spacing", "severity": "off" },
    { "rule": "*-spaces", "severity": "off" },
    { "rule": "*-order", "severity": "off" },
    { "rule": "*-dangle", "severity": "off" },
    { "rule": "*-newline", "severity": "off" },
    { "rule": "*quotes", "severity": "off" },
    { "rule": "*semi", "severity": "off" }
  ],

  // 需要校验的文件类型
  "eslint.validate": [
    "javascript",
    "javascriptreact",
    "typescript",
    "typescriptreact",
    "vue",
    "html",
    "markdown",
    "json",
    "jsonc",
    "yaml",
    "toml"
  ]
}
```

## 二、配置 Husky 与 lint-staged

光靠自觉保存格式化不够，提交前用 Husky 卡一道门，再配合 `lint-staged` 只扫描暂存区改动的文件（全量扫大项目太慢了）。

```bash
pnpm i -D husky lint-staged
```

在 `package.json` 的 `scripts` 里加上准备脚本（或者直接跑 `npx husky-init`），初始化后根目录会出现 `.husky` 目录：

```json
{
  "scripts": {
    "prepare": "husky install"
  }
}
```

添加 `pre-commit` 钩子：

```bash
npx husky add .husky/pre-commit "npx lint-staged"
```

## 三、配置 Commitlint

多人协作时提交日志最好按 Angular 规范统一一下前缀，后面查记录、自动生成 Changelog 都省事：

| 类型 | 说明 |
| --- | --- |
| `feat` | 新功能 |
| `fix` | 修 Bug |
| `docs` | 文档变更 |
| `style` | 代码格式调整（不影响逻辑，非 CSS 样式） |
| `refactor` | 重构（既非新功能也非修 Bug） |
| `perf` | 性能优化 |
| `test` | 补充或修改测试 |
| `build` | 构建流程或依赖变动 |
| `ci` | CI 配置修改 |
| `chore` | 其他杂项（脚手架、工具配置等） |
| `revert` | 回滚提交 |

安装依赖：

```bash
pnpm add -D @commitlint/config-conventional @commitlint/cli
```

根目录新建 `commitlint.config.cjs`：

```javascript
module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [
      2,
      'always',
      [
        'feat',
        'fix',
        'docs',
        'style',
        'refactor',
        'perf',
        'test',
        'chore',
        'revert',
        'build',
      ],
    ],
    'type-case': [0],
    'type-empty': [0],
    'scope-empty': [0],
    'scope-case': [0],
    'subject-full-stop': [0, 'never'],
    'subject-case': [0, 'never'],
    'header-max-length': [0, 'always', 72],
  },
}
```

在 `package.json` 的 `scripts` 里加一条命令：

```json
{
  "scripts": {
    "commitlint": "commitlint --config commitlint.config.cjs -e -V"
  }
}
```

再加一个 `commit-msg` 钩子：

```bash
npx husky add .husky/commit-msg
```

打开生成的 `.husky/commit-msg`，写入：

```bash
#!/usr/bin/env sh
. "$(dirname -- "$0")/_/husky.sh"
pnpm commitlint
```

之后提交时必须带上英文冒号前缀，否则会被拦下，例如：

```bash
git commit -m "feat: 新增 commitlint 提交校验"
```

## 四、多环境变量配置

开发、测试、生产三套接口地址分开管理，免得打包上线时手改代码改漏。根目录新建三个文件：

```bash
touch .env.development .env.test .env.production
```

注意 Vite 默认只会把 **`VITE_` 开头**的变量暴露给前端代码读取。

`.env.development`：

```env
NODE_ENV = 'development'
VITE_APP_TITLE = 'Vue 3 + Vite + TSX'
VITE_APP_BASE_API = '/dev-api'
VITE_APP_BASE_URL = 'http://localhost:3000'
```

`.env.test`：

```env
NODE_ENV = 'test'
VITE_APP_TITLE = 'Vue 3 + Vite + TSX'
VITE_APP_BASE_API = '/test-api'
VITE_APP_BASE_URL = 'http://junsen.online:7001'
```

`.env.production`：

```env
NODE_ENV = 'production'
VITE_APP_TITLE = 'Vue 3 + Vite + TSX'
VITE_APP_BASE_API = '/prod-api'
VITE_APP_BASE_URL = 'http://junsen.online:3000'
```

在 `package.json` 里按 `--mode` 区分打包命令：

```json
{
  "scripts": {
    "build:test": "vue-tsc && vite build --mode test",
    "build:pro": "vue-tsc && vite build --mode production"
  }
}
```

想让 `import.meta.env` 有完整的 TS 类型提示，在 `src/env.d.ts` 里补上声明：

```ts
/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_APP_TITLE: string
  // 按需补充其他 VITE_ 变量
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
```

![image-20240221012925698](./images/vite-project-init/24ycux-2.png)

## 五、路径别名

在 `vite.config.ts` 里把 `@` 指向 `src` 目录。如果引入 `node:path` 时 TS 标红，先装一下 `pnpm i -D @types/node`（记得 `tsconfig.json` 里也同步配一下 `paths` 以便编辑器跳转）。

```ts
resolve: {
  alias: {
    '@': path.resolve('./src'),
  },
}
```

![image-20240221014556916](./images/vite-project-init/2eo2iz-2.png)

## 写在最后

**为什么不用 Prettier？**  
套用 antfu 的原话：既然项目已经上了 ESLint，它本身就能做格式化而且更可控；ESLint + Prettier 并存往往要调一堆冲突规则，反而增加了配置负担。

整套基建配完之后，格式校验、Git 提交约束、多环境切换和 TS 类型检查一次性闭环，后面写业务和 Code Review 都会清净不少。后续打算再把 Node、Webpack、Vite 的构建原理也过一遍记下来。
