# 长文朗读器

一个本地运行的长文章朗读器，支持：

- 粘贴文章
- 粘贴公开网页链接并自动提取正文
- 上传 TXT / Markdown / PDF
- 自定义每次朗读时长
- 浏览器本地语音
- Edge TTS 免费神经语音
- 暂停、继续、结束和保存当前段落

## 启动

```bash
npm start
```

然后打开：<http://127.0.0.1:8787>

## 手机访问

让手机和 Mac 连接同一个 Wi-Fi。运行 `npm start` 后，终端会显示一行“手机访问”，例如：

```text
手机访问：http://192.168.1.8:8787
```

在手机浏览器打开这个地址即可。Mac 必须保持开机且程序保持运行；网页内容提取和 Edge TTS 都由 Mac 完成。

## Edge TTS

项目会在 `.venv` 中安装 `edge-tts`，不需要 OpenAI API Key，也不需要充值。首次安装依赖后，直接运行：

```bash
npm start
```

当前默认声音是中文女声 `zh-CN-XiaoxiaoNeural`，也可以在页面切换中文男声、英文声音或浏览器本地语音。

## 网页链接

把公开网页链接粘贴到“读取网页正文”输入框即可。登录页、付费墙页面和完全依赖浏览器 JavaScript 动态加载的页面，可能无法直接提取正文。

## 当前版本说明

Edge TTS 请求被封装在 `server.js` 的 `/api/speech` 中。它通过项目内的 Python 虚拟环境生成 MP3，不会使用 OpenAI API Key。
