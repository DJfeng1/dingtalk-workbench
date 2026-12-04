# GitHub 发布与在线升级指南

代码已经完成脱敏，可以放心上传到 GitHub。下面是发布步骤，以及让别人自动收到升级推送的方法。

> **你的 Key 额度用完，不影响别人使用。** 软件内置零成本、离线可用的本地规则引擎，别人下载后默认就走规则模式，开箱即用，不需要你的 Key。AI 通道只是可选的"措辞增强"，谁想要 AI 增强，在自己设置里填自己的 Key 即可（各家新用户都有免费额度）。发布包里所有 Key 都是空的。

## 一、上传到 GitHub（已完成 ✅）

代码已推送到公开仓库：**https://github.com/DJfeng1/dingtalk-workbench**

项目根目录：`D:\AI工作区\dingtalk-workbench\`

后续更新代码时，只需：
```powershell
cd "D:\AI工作区\dingtalk-workbench"
git add .
git commit -m "更新说明"
git push
```

已配置 `.gitignore`，会自动排除：
- 本机配置 `config.json` / `config.json.bak`（含你的 Key 和姓名，绝不上传）
- 运行数据 `data/`、登录态 `runtime/`
- 构建产物 `dist/` / `build/`、`probe/` 探针脚本

> 上传到 GitHub 的是**源码 + 干净配置模板 `config.template.json`**，别人下载后自己填 API Key 即可。

## 二、发布安装包（已完成 ✅ v1.0.10，最新）

最新 Release：**https://github.com/DJfeng1/dingtalk-workbench/releases/tag/v1.0.10**
附件：`DingTalkWorkbench-Setup-v1.0.10.exe`（56.7 MB）
（历史版本：v1.0.8 https://github.com/DJfeng1/dingtalk-workbench/releases/tag/v1.0.8 、v1.0.7 https://github.com/DJfeng1/dingtalk-workbench/releases/tag/v1.0.7 、v1.0.6 https://github.com/DJfeng1/dingtalk-workbench/releases/tag/v1.0.6 、v1.0.5 https://github.com/DJfeng1/dingtalk-workbench/releases/tag/v1.0.5 、v1.0.4 https://github.com/DJfeng1/dingtalk-workbench/releases/tag/v1.0.4）

**发给同事**：把上面的 Release 链接发给同事，他们下载 exe 双击安装即可（无需管理员权限）。已开启自动升级的同事启动后会自动收到 v1.0.10 升级提示，点一下即可静默安装。

以后发新版：
1. 改代码 → 改 `src/version.mjs` 版本号 → `node build-exe.mjs` 重新打包
2. 打开 https://github.com/DJfeng1/dingtalk-workbench/releases → **Create a new release**
3. Tag 填新版本号（如 `v1.0.7`），上传安装包时**用英文名**（如 `DingTalkWorkbench-Setup-v1.0.7.exe`，中文名会被 GitHub 转义成 `-.exe`，导致在线升级识别不到）
4. 点 **Publish release** —— 开启自动升级的同事会自动收到提示
5. Release 说明正文用纯文本写（不要带 markdown 的 `##`、`-`），否则客户端升级提示会显示这些符号；客户端也会自动清洗正文

## 三、开启在线升级推送（关键）

客户端升级功能已内置，官方仓库地址已写进程序默认值，**无需任何配置**：
- v1.0.9 起：配置里没填仓库也能直接收到升级推送（内置官方仓库兜底），老版本升级到 1.0.9 后同样开箱即用
- 也可在设置 → 「在线升级」区手动改仓库（升级来源选 `github`，仓库填 `DJfeng1/dingtalk-workbench`）并打开「自动检查更新」

之后：
- 工作台启动 8 秒后自动检查一次，之后每 2 小时检查
- 你发新 Release（版本号比本地高、且带 `.exe` 附件）时，用户端会**自动弹出升级提示**
- 用户点一下即可下载并安装（SHA256 校验 + 静默安装 + 自动重启）

版本号规则：客户端比较的是 `v1.0.6` 这类语义版本，**每次发 Release 要递增版本号**（如 v1.0.7），否则不会提示升级。

## 四、手动清单模式（可选，用于自建升级服务器）

如果不走 GitHub，可以把 `dist\update.json` 放到任意可访问的网址：
1. 把 `update.json` 里 `asset.url` 的占位地址改成真实 exe 下载直链
2. 设置里升级来源选 `manifest`，清单地址填这个 json 的 URL
3. 客户端会读清单判断版本并下载

`dist\update.json` 已自动生成（含当前 exe 的 SHA256）。每次重新打包后，运行 `node make-manifest.mjs` 重新生成清单。

## 五、⚠️ 重要：吊销旧 Key

你的百川 API Key `sk-d8e83bc7...` 之前曾被打进旧安装包、也可能在历史记录里暴露过。虽然本次已从所有代码和产物中清除，但为安全起见：

1. 登录百川控制台，吊销/重置这把 Key
2. 新 Key 放到本机凭据文件 `C:\Users\Administrator\.dsh\.credentials.yaml` 的 `BAICHUAN_API_KEY:` 项
3. 工作台已支持从凭据文件读取，配置里不用再写明文 Key

## 六、本次新增功能一览

**v1.0.10（最新）**
- **修复操作记录乱码**：清理了 2026-11-25 补录时因编码问题写入的乱码记录；后端同时加了乱码防护，标题出现替换符或整串问号时拒绝写入，避免再产生

**v1.0.9**
- **修复在线升级卡死**：老版本（配置里没有仓库地址的）升级到 1.0.9 后也能直接收到升级推送，不再卡在红色「未配置仓库」提示
- 升级模块内置官方仓库兜底：任何版本点「检查更新」都能正常工作，无需手动配置仓库

**v1.0.8**
- **日报按事项汇报**：同一件事的多条沟通归并为一条事项，标题=事项名、括号=对接人、正文=汇报口吻的进展，不再堆砌聊天原话
- **事项智能归类**：内置事项词典（墨盒视频、印彩呈底色、字幕调整、素材查找等），一件一条清晰列出

**v1.0.7**
- **日报 123 归类**：按「工作类别」或「按对接人」分组编号列出，设置里可随时切换
- **来源清晰区分**：日报和看板明确标注「💬 私聊」与「📣 群@（带群名）」，不再混在一起
- **看板去杂**：闲聊和无实质内容不进任务看板，只留真正的工作事项

**v1.0.6**
- **升级提示不乱吗**：自动清洗 Release 说明，去掉 markdown 符号与乱码行
- **升级下载不超时**：长超时 + 断点续传 + 失败自动重试，59MB 安装包慢网络也能下完
- **本地日报显示真名**：上传到 GitHub 的文件已脱敏，软件本地运行时正常显示真实人名

**v1.0.5**
- **日报归纳**：按对接人分组、去重、限额，不再逐条罗列
- **任务看板去杂**：闲聊/无实质内容消息不再生成任务，历史纯闲聊已清理
- **修复在线升级**：默认填好 GitHub 仓库地址，点「检查更新」不再报「未配置仓库」

> 隐私边界：公开仓库里的源码、配置、文档均无真实姓名和 Key；软件是本地私密使用，运行时日报/看板正常显示同事真名。

**v1.0.4**
- **在线升级**：GitHub Releases / 自定义清单，自动检查 + 推送提示 + 校验安装
- **脱敏**：源码、配置、安装包均无明文 Key 和真实姓名
- **AI 总结改版**：日报/周报/任务卡片改为连贯段落，不再一段一句
- **苹果风格 UI**：iOS 蓝主色、毛玻璃顶栏侧栏、圆角与柔和动画
- **我发出的**：跟踪自己答应别人的事
- **媒体消息解析**：图片/语音/文件消息不再被丢弃
- **桌面提醒**：高优先级与截止前提醒
- **钉钉直接回复**：看板/卡片一键回复
- **周报自动生成**、**CSV 导出**、**精简版构建**、**includeKeywords 设置项**
