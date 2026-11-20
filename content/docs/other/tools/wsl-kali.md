---
title: WSL 安装 Kali
description: 在 WSL 中安装 Kali Linux、更换软件源并启用图形化界面。
date: 2025-05-01 16:57:07
lastmod: 2025-05-01 16:57:07
---
# WSL安装kali
## 安装

安装的非C盘位置

```powershell
wsl --install -d kali-linux --name kali --location E:\Hyper\kali\
```

## 修改软件源

```bash
sed -i "s@http://http.kali.org/kali@https://mirrors.tuna.tsinghua.edu.cn/kali@g" /etc/apt/sources.list
```

## 安装图形化功能

```bash
sudo apt install -y kali-win-kex
```

## 从Windows终端中启动界面

```powershell
wsl -d kali kex --esm --wtstart -s
```

