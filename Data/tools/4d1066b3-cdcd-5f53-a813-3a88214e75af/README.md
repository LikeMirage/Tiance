# DeepSeek 官方语音识别

在天策的「文档解析」工具组启用此工具。在会话中提供音视频文件路径即可转写，工具使用模型集中已启用的 DeepSeek 供应商凭据。音频会发送到 DeepSeek，按音频时长计费。

```json
{"input_path": "会议录音.m4a", "output_dir": "音频转写"}
```

相对路径基于当前工作区。支持普通录音、视频的第一条音轨和微信 SILK v3 语音。工具在本地将声道混合为 16 kHz 单声道 16 位 PCM WAV。短音频整段提交，长录音在接近切点的停顿处分段，每段最多 120 秒。选不到停顿时按采样点切分。

每次转写独立建目录。`transcript.txt` 保存全文，`transcript.json` 保存各段文本、本地切片起止时间、官方返回的时长和请求编号。时间从解码后音轨的第一个采样算起。DeepSeek 仅返回整段文本，无法提供句级或词级时间戳。中途失败时，JSON 的 `partial` 状态和已完成片段可用于核对进度。

接口与计费见 [DeepSeek 官方语音识别指南](https://api-docs.deepseek.com/zh-cn/guides/asr/)。
