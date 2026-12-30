---
description: "ctx.web 的失败即关闭、由屏幕器把关的 HTTP(S) 抓取后端：部署方如何挂载页面保护筛查，使任何页面正文都不会未经筛查地抵达模型。"
kind: "package-reference"
---

# @deepseek-ai/dsh-web-fetch-screened

[English](README.md) | 中文

## 概述

有了 `dsh-web-fetch-screened`，harness 可以通过 web 服务（`ctx.web`）抓取公共 HTTP(S) 页面，用你自己的页面保护屏幕器对其可读文本的每个单元逐一分类，并且只把屏幕器批准的内容放在全新的随机数围栏内返回。当部署不能把未经审查的页面交给模型时选择它：注入文本会被扣留，隐藏标记不会抵达模型，而缺失、不可达、超时、返回非 2xx、格式错误、或报告了错误模型的屏幕器会拒绝整个页面，而不是放行。代价是每次抓取多一次往返，以及你必须配置一个屏幕器端点。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

在已加载 web 服务的组合中挂载本提供方并指向你的屏幕器；它以 `screened` 抓取提供方身份注册，因此当它是唯一可用的抓取后端时，`ctx.web.fetch()` 会自动解析到它——也可以用 `fetchProvider: screened` 固定。

### 何时选择

当部署把抓取到的页面视为不可信输入、并且有可调用的页面保护屏幕器时选择此后端：每个段落都会被打分，注入单元会被扣留，幸存文本会被围栏包裹，使模型能区分页面数据与指令。当没有可用的屏幕器端点时应避免它——没有端点时提供方会拒绝每个页面而不是未经筛查地返回，此时 `dsh-web-fetch-http` 是不带筛查的有界抓取后端。

### 最小配置

加载 web 服务与本提供方；`screenerUrl` 是必填项，其余字段都在插件构造时验证，因此不可用的值会直接报错，而不是构造出无法筛查的提供方。

```yaml
- name: '@deepseek-ai/dsh-web'
- name: '@deepseek-ai/dsh-web-fetch-screened'
  screenerUrl: 'https://your-screener.example/decide'
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `screenerUrl` | 必填 | 页面保护屏幕器端点；没有它就不会返回任何页面正文 |
| `screenerAuthToken` | `''` | 发给屏幕器的 Bearer 令牌；为空则不发送 `Authorization` 标头 |
| `screenerModelSha` | 未设置 | 屏幕器模型的固定 64 位十六进制摘要；每个回答都必须报告它 |
| `crawlerUrl` | 未设置 | 用于 JS 渲染页面的 Crawl4AI 兼容端点；未设置表示没有渲染路径 |
| `crawlerApiToken` | `''` | 发给爬虫的 Bearer 令牌；为空则不发送 `Authorization` 标头 |
| `timeoutMs` | `30000` | 覆盖页面、屏幕器与爬虫的每次抓取超时 |
| `maxBytes` | `1000000` | 页面与每个爬虫结果的最大响应主体字节数 |
| `highThreshold` | `0.5` | 达到该分数的筛查单元会被从页面中扣留（使用校准版 `screen_v4` 门控的部署建议设为 `0.05`） |
| `elevatedThreshold` | `0.05` | 达到该分数的幸存单元会被报告为 elevated 警告 |

生成的[配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-web-fetch-screened)是每个受支持字段及其 JSDoc 的穷尽式真源。

### 抓取返回什么

成功调用产生 `WebFetchResult`，其正文为 `text`：页面可读文本中每个被扣留的单元都被替换为 `[withheld:screen]`，整体包裹在 `«untrusted-web-<nonce>» … «untrusted-web-<nonce>»` 围栏内，其中随机数每次抓取都重新生成。非 2xx 页面仍是结果——状态码是被抓取资源状态的一部分——`WebError` 只用于无法安全获取页面或无法安全筛查它的失败。

```text
const page = await ctx.web.fetch({ url: 'https://example.com' })
// page.body.kind === 'text'
// page.body.content: fenced, screened, withheld units replaced
```

### 失败与恢复

筛查或传输失败会抛出 `WebError`，其中包含可供程序路由的错误码：`WEB_INVALID_URL`、`WEB_BLOCKED_URL`、`WEB_FETCH_TOO_LARGE`、`WEB_FETCH_TIMEOUT`、`WEB_ABORTED`、`WEB_PROVIDER_ERROR` 或 `WEB_SCREEN_PROVIDER_ERROR`。没有任何失败路径会返回页面正文：不可达、超时、非 2xx、格式错误或模型不匹配的屏幕器都会拒绝整个页面；面向模型的 `web_fetch` 工具会在自己的错误包装层内把失败文本呈现给模型。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释提供方背后的设计决策；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

本包基于一项职责分离和一条拒绝规则：

- **获取与判断分离。** 本提供方拥有 URL 校验、传输、字节上限、可读文本提取、隐藏内容移除与围栏；你的屏幕器拥有对每段文本的裁决。分数达到 `highThreshold` 的单元会被扣留，而重叠窗口所连接的单元会一起被扣留，因此跨空行拆分的载荷无法漏过。
- **按构造失败即关闭。** 任何无法产出可信裁决的路径——端点缺失、连接失败、截止期限、非 2xx 回答、无法读取的 JSON、降级或超出范围的概率、缺失或不匹配的 `model_sha256`——都会抛出异常。不存在返回屏幕器未批准页面正文的代码路径。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置 schema、上限验证、提供方注册 |
| [`src/provider.ts`](src/provider.ts) | `ScreenedFetchProvider`：单一截止期限、有界读取、提取、筛查、围栏 |
| [`src/screen.ts`](src/screen.ts) | 提取净化、单元切分、重叠窗口、decide-v2 结构、围栏 |
| [`src/screener.ts`](src/screener.ts) | 屏幕器 HTTP 客户端与对不可信裁决的每种拒绝 |
| [`src/crawler.ts`](src/crawler.ts) | 可选的 JS 渲染路径及其响应结构提取 |
| [`src/policy.ts`](src/policy.ts) | 页面 URL 与端点 URL 校验、本地／私有地址拒绝 |
| — | 不发布运行时不变量配套入口；除所属 seam 强制执行的约定外，本包没有独立的事件序列或可变数据关系。 |

### 读取路径

抓取先校验 URL，在单一截止期限拥有整个操作的前提下读取页面（或让已配置的爬虫渲染它）并遵守字节上限，然后提取可读文本并筛查：以空行分隔的段落成为单元，每个单元加上连接相邻单元的窗口成为一批问题，所有问题都被回答之后才组装任何文本。幸存文本用全新的 128 位随机数加围栏，且文本内每个围栏标记字符都会被转义，因此页面正文无法伪造围栏。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享词汇逐步进入服务、面向模型的工具与设计依据。

- [web 子系统](../../../docs/subsystems/web.zh.md)——穷尽式的抓取请求／结果词汇与错误码。
- [web 包映射](../README.zh.md)——web 家族与各包角色。
- [dsh-web](../web/README.zh.md)——本提供方注册进入的 web 服务。
- [dsh-tool-web](../tool-web/README.zh.md)——渲染本提供方正文的面向模型 `web_fetch` 工具。
- [生成配置目录](../../../docs/config-catalog.zh.md#deepseek-aidsh-web-fetch-screened)——每个受支持配置字段及其源声明。
- [web 能力 seam 决策](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.zh.md)——搜索与抓取为何共用一项提供方选择服务。

-----

<a id="model-experience"></a>
## 模型体验

间接地，通过 `dsh-tool-web`：该工具把本提供方经围栏与筛查的页面正文置于抓取结果包装层内，而屏幕器端点、其凭据与每个被扣留的单元都保持隐藏。

#### KV Cache 影响

不会直接导致 KV Cache 失效；请求前缀变更由上述消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制说明提供方何时不安全或不合适。它们是当前包约束。

- **每个页面都需要可信的屏幕器**——没有 `screenerUrl`，或屏幕器不可达、超时、返回非 2xx、返回格式错误的 JSON 或概率、或报告的模型不是固定的 `screenerModelSha` 时，整个页面都会被拒绝；不存在未经筛查的回退。
- **每批单元一次屏幕器往返**——段落较多的页面要为十一个问题的每批加其重叠窗口发送一次请求，全部共享与页面读取相同的单一 `timeoutMs` 预算。
- **只筛查文本内容**——HTML 与文本正文可解码；二进制或不支持的响应主体不产生可读文本，而 JS 渲染路径需要你配置 `crawlerUrl`。
- **本包不解析主机名**——它按名称拒绝本地与私有地址字面量以及本地主机名，但解析到私有地址的主机名由传输层拒绝，而非本提供方的策略。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>