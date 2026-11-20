---
title: Consul 安装文档
description: Consul 服务端启动命令与常用参数。
date: 2026-04-24 10:39:32
lastmod: 2026-04-24 10:39:32
---
## 服务端启动命令

```sh
consul agent -server -bootstrap-expect 1 -data-dir ${Consul_PATH}/consul/data -ui -config-dir ${Consul_PATH}/consul/consul.d -bind=172.25.74.176 -client=0.0.0.0
```