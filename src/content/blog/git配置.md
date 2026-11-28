---
title: 'git配置'
description: '环境配置'
pubDate: '2023-11-15 14:28:00'
tags: ["Git", "环境配置"]
categories: ["自动化"]
---

## 创建文件

```bash
ssh-keygen -t rsa -C 'xxx@qq.com' -f ~/.ssh/gitee_id_rsa
ssh-keygen -t rsa -C 'xxx@qq.com' -f ~/.ssh/github_id_rsa
ssh-keygen -t rsa -C 'xxx@qq.com' -f ~/.ssh/gitlab_id_rsa
```

## config配置

```
# gitee
Host gitee.com
HostName gitee.com
PreferredAuthentications publickey
IdentityFile ~/.ssh/gitee_id_rsa
# github
Host github.com
HostName github.com
PreferredAuthentications publickey
IdentityFile ~/.ssh/github_id_rsa
# 璟胜gitlab
Host gitlab.xxx.com
HostName gitlab.xxx.com
PreferredAuthentications publickey
IdentityFile ~/.ssh/githlab_id_rsa
```