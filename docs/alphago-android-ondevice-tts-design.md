# AlphaGo Android 端侧离线 TTS 与语音对话技术方案

> **技术路线锁定（2026-11）**：**Android 原生（Kotlin + Jetpack Compose）+ 纯端侧离线 TTS（无云端音频依赖）+ 对接 Alpha `@alpha/adk` 文本 Agent**。
> 本方案衔接总调研文档 [alphago-voice-research.md](./alphago-voice-research.md)，聚焦 Phase 1 端侧 TTS 选型、音频流水线、工程目录与 Phase 2 纯端侧全语音闭环设计。

---

## 一、核心架构洞察：纯端侧语音前端 + 纯文本连 Alpha Agent

选择 **Android 原生 + `sherpa-onnx` 端侧推理**，会解锁一个极其优雅的系统架构：**所有语音计算留在手机端本地完成，网络层只传纯文本给 `@alpha/adk`**。

```mermaid
flowchart TB
    subgraph Android["AlphaGo Android App (Kotlin + Jetpack Compose)"]
        UI["Compose UI<br/>对话页 / 实时声波 / 音色与模型管理"]
        Sanitizer["端侧口语清洗 + 自适应分句器<br/>去 Markdown / 折叠代码块 / 首句激进切分"]
        
        subgraph Sherpa["统一端侧音频引擎 (sherpa-onnx AAR / 可插拔 LocalTtsEngine)"]
            VAD["Phase 2: 本地 Silero VAD<br/>静音检测 & Barge-in 触发"]
            ASR["Phase 2: 本地 ASR<br/>SenseVoice / Streaming Paraformer"]
            TTS["Phase 1: 本地 TTS (OfflineTts)<br/>Matcha ZH-EN (默认) / Kokoro v1.1-zh"]
        end

        AudioOut["AudioTrack (MODE_STREAM + LOW_LATENCY)<br/>0ms pause+flush 瞬停打断"]
        AudioIn["AudioRecord + AcousticEchoCanceler"]
        Storage["context.filesDir/models/<br/>按需下载 + SHA256 校验"]
    end

    subgraph Alpha["Alpha Agent 后端 (仅文本通信)"]
        ADK["@alpha/adk + Session + Memory<br/>SSE / HTTP / Tailscale 接入"]
    end

    AudioIn --> VAD --> ASR
    ASR -->|"纯文本 (零云端音频费)"| ADK
    ADK -->|"model.delta 文本流"| Sanitizer
    Sanitizer -->|"子句队列"| TTS
    TTS -->|"generateWithCallback FloatArray 分片"| AudioOut
    Storage -.->|"加载 .onnx / lexicon / voices"| Sherpa
    VAD -.->|"用户插话: callback 返回 0 + flush()"| AudioOut
    VAD -.->|"steer(newTranscript)"| ADK
```

**四大核心红利**：
1. **零云端 TTS/ASR 费用**：说话再多也只消耗 LLM 文本 Token，音频 0 成本、隐私不出手机。
2. **弱网极稳**：不需要通过蜂窝网传输高带宽 PCM/WebRTC 音频流，只需极轻的文本 SSE/HTTP 即可完成完整语音交互。
3. **一套引擎打通全链路**：Phase 1 引入的 `sherpa-onnx` AAR，在 Phase 2 无需换引擎即可直接启用端侧 Silero VAD 与端侧中英混读 ASR（SenseVoice / Paraformer）。
4. **Android 原生红利**：无 JS 桥接开销，后续可顺滑扩展 `ForegroundService` 息屏播报、全局悬浮球、甚至注册为 Android **系统级 `TextToSpeechService`**。

---

## 二、2026 Android 端侧中英文 TTS 模型深度横评

实测与公开基准表明，端侧 TTS 的关键指标是 **RTF（Real-Time Factor = 合成耗时 / 音频时长，必须 `< 0.5` 才能流畅对话）**、**体积/内存** 与 **中英混读自然度**。

| 模型方案 | 推理引擎 | 模型体积（含词表/声码器） | Android 实测 RTF | 峰值内存 | 中文 & 中英混读表现 | 定位与建议 |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| **`matcha-icefall-zh-en`**<br/>+ `vocos-16khz-univ`<br/>**★ Phase 1 默认主力** | `sherpa-onnx` (CPU) | **~90 – 110 MB** | **0.18 – 0.30**<br/>（3–5× 实时速度） | **~300 MB** | 流畅自然、自带 `espeak-ng-data` + 中文词典与数字/日期 FST 规则 | **实时对话首选**：全机型流畅、首句出声极快、发热与内存控制最佳 |
| **`kokoro-multi-lang-v1_1`**<br/>(82M, 103 中英音色)<br/>**★ 旗舰高音质档位** | `sherpa-onnx` (CPU) 或 LiteRT (GPU FP16) | FP16 ~164 MB + `voices.bin` 53 MB ≈ **217 MB**（FP32 ~380 MB） | CPU FP32: 1.1–2.4（中端偏慢）<br/>旗舰多核 / LiteRT GPU: **0.22 – 0.35** | 350 – 500 MB (优化后)<br/>~1.5 GB (FP32) | **端侧拟人度天花板**，103 种中英音色，接近云端水准 | **可选下载高质包**：适合骁龙 8 系等旗舰机；⚠️ **避坑：优先用 FP16，慎用 INT8**（INT8 频谱相关度从 0.994 降至 0.874，短句偶发金属电音或异常帧） |
| **`Qwen3-TTS-0.6B`**<br/>(`qwen3-tts.cpp` / MNN) | `llama.cpp` (GGUF Q4_K_M) 或阿里 MNN | ~400 – 600 MB+（含 12Hz Tokenizer） | 旗舰机优化后 ~0.3–0.5（高功耗） | ~800 MB – 1.2 GB | **最强表现力**：支持 3 秒声音克隆、方言与情感指令 | **Phase 3 极客扩展插件**：需独立 C++ NDK 推理链路，发热与体积较大，不适合作为首版唯一引擎 |
| **`Supertonic v3`**<br/>(66M–99M Flow-Matching) | ONNX Runtime | ~100 MB | 5 步 ~0.79（中端 CPU）<br/>2 步 ~0.17（极快） | ~500 – 900 MB | 5 步不错，但 2 步中文声调发虚发机械 | 表现不如 Matcha（速度）与 Kokoro（音质）组合 |
| **`vits-melo-tts-zh_en`** | `sherpa-onnx` | ~165 MB | 低端核偏慢（需 int8） | ~400 MB | 中英文本归一化好，仅单音色 | 已被 `matcha-icefall-zh-en` 和 `kokoro v1.1-zh` 拉开代差 |

### 推荐双档位策略（通过统一接口可热切换）
- **内置/默认下载档（极速对话）**：`matcha-icefall-zh-en`（~100 MB，RTF ~0.2，保证任何 Android 手机打开就能秒出声）。
- **进阶下载档（旗舰高拟人）**：`kokoro-multi-lang-v1_1`（FP16 + 103 音色，用户可在设置页一键下载切换，后续支持接入 LiteRT GPU 加速）。
- **架构预留**：抽象 `LocalTtsEngine` 接口，未来想接入 `Qwen3-TTS-0.6B`（`qwen3-tts.cpp` / MNN）或 LiteRT Kokoro，只需新增一个实现类，UI 和音频播放器零改动。

---

## 三、Android 端侧 TTS 关键工程设计与避坑指南

### 1. `sherpa-onnx` Android 依赖获取方式（关键实坑）
- `sherpa-onnx` 官方 **不发布到 Maven Central**，而是通过 GitHub Releases（`k2-fsa/sherpa-onnx/releases`）分发预编译的 `sherpa-onnx-x.y.z.aar`。
- 工程中在 `apps/alphago-android/app/libs/` 放置对应 `.aar`（或配置 Gradle 下载任务 + SHA256 校验，不把大二进制提交进 Git，并保留版本清单脚本）。

### 2. 模型分发：绝不打进 APK，统一落盘 `context.filesDir`
- 原因一：Kokoro FP16 + 音色文件超 200 MB，直接进 `assets/` 会导致 APK 膨胀且更新困难。
- 原因二：JNI C++ 读取 `espeak-ng-data` 目录、FST 规则文件与大权重时，直接读取 `context.filesDir/models/<modelId>/` 的真实文件路径（初始化 `OfflineTts(assetManager = null, config = ...)`）最稳定，彻底规避 Android `AssetManager` 文件描述符与子目录读取坑。
- 开发期可支持 **ADB push 快速导入本地模型包** + **App 内断点续传下载与 SHA256 校验** 双路径。

### 3. 流式起播与 0ms 瞬停打断流水线
- **线程安全约束**：`sherpa-onnx` 的 `OfflineTts` 实例 **不是线程安全的**，必须限定在单线程 Coroutine Dispatcher（`Dispatchers.IO.limitedParallelism(1)`）或受 `Mutex` 保护的 `TtsActor` 内执行。
- **边合成边播报**：调用 `OfflineTts.generateWithCallback(text, sid, speed) { samples: FloatArray -> ... }`：
  - 将 `FloatArray`（`[-1.0, 1.0]`）就地转换为 `ShortArray`（PCM 16-bit）写入 **`AudioTrack`（`MODE_STREAM` + `PERFORMANCE_MODE_LOW_LATENCY`）**；
  - 实时计算每个分片的 RMS 振幅发射给 `StateFlow<Float>`，直接驱动 Compose 声波动画；
  - **0ms 打断**：在 `AtomicBoolean` 置位取消时，回调立即返回 **`0`** 中止 C++ 原生推理，同时主控立刻执行 `audioTrack.pause(); audioTrack.flush()` 清空硬件缓冲区。
- **长文本与 Agent 流式分句（端侧 Chunker）**：
  - 即使是本地 TTS，一次把 300 字塞进 `OfflineTts` 也会拉高首句延迟与峰值内存。
  - 在 Kotlin 端实现轻量 **口语清洗 + 分句队列（`SpeechQueue`）**：首句遇到 `，。！？；：\n` 且 ≥ 8 字立即送入合成，后续按完整标点 20–50 字送入，配合双缓冲 `Channel<PcmChunk>` 实现句间零停顿衔接。

### 4. 核心接口抽象草案（Kotlin）

```kotlin
// apps/alphago-android/.../tts/LocalTtsEngine.kt
data class TtsModelSpec(
    val id: String,               // e.g. "matcha-icefall-zh-en", "kokoro-v1.1-zh-fp16"
    val displayName: String,
    val sampleRate: Int,
    val speakerCount: Int,
    val sizeMb: Int,
)

data class SynthesisProgress(
    val chunkIndex: Int,
    val amplitude: Float,         // 0f..1f，驱动 Compose 声波 UI
    val rtf: Float? = null,       // 端侧性能遥测，方便真机调优 numThreads
)

interface LocalTtsEngine {
    val activeModel: StateFlow<TtsModelSpec?>
    suspend fun loadModel(spec: TtsModelSpec, modelDir: File, numThreads: Int = 4)
    fun synthesizeStream(
        text: String,
        speakerId: Int = 0,
        speed: Float = 1.0f,
    ): Flow<PcmFrame>             // 取消 Flow 即自动令 JNI callback 返回 0
    fun unload()
}
```

---

## 四、推荐工程目录结构（`apps/alphago-android`）

```text
apps/alphago-android/
├── build.gradle.kts
├── settings.gradle.kts
├── gradle/
│   └── libs.versions.toml         # 统一管理 Compose / Coroutines / OkHttp / Serialization 版本
├── scripts/
│   └── fetch-sherpa-aar.ps1       # 一键拉取指定版本 sherpa-onnx AAR & 校验 SHA256
└── app/
    ├── build.gradle.kts
    └── src/main/
        ├── AndroidManifest.xml    # FOREGROUND_SERVICE_MEDIA_PLAYBACK / INTERNET / RECORD_AUDIO(Phase 2)
        └── java/com/alpha/alphago/
            ├── MainActivity.kt
            ├── tts/
            │   ├── LocalTtsEngine.kt
            │   ├── SherpaTtsEngine.kt        # 支持 Matcha + Kokoro 双配置
            │   ├── SpeechSanitizer.kt        # 去 Markdown / 代码块折叠 / 分句器
            │   ├── PcmStreamPlayer.kt        # AudioTrack 低延迟流式播控 + AudioFocus + 0ms 打断
            │   └── ModelRepository.kt        # 模型包下载 / 解压 / SHA256 / ADB 本地导入
            ├── service/
            │   └── VoicePlaybackService.kt   # ForegroundService + MediaSession 息屏续播
            ├── agent/                        # Phase 2 预留：对接 Alpha ADK 纯文本 SSE/HTTP 客户端
            │   └── AlphaAgentClient.kt
            └── ui/
                ├── TtsPlaygroundScreen.kt    # Phase 1：文本朗读、音色/语速、RTF 仪表盘、打断测试
                ├── ModelManagerScreen.kt     # 模型下载、切换与存储空间管理
                └── components/
                    └── WaveformVisualizer.kt # Compose Canvas 实时声波组件
```

---

## 五、分阶段落地计划

1. **Step 1 · 本机环境就绪（10 分钟）**
   - 安装 **JDK 21**（替代现有非 LTS 的 OpenJDK 18）与 **Android SDK + Platform-Tools (`adb`)**（可通过 Android CLI 插件或 Android Studio 配置）。
2. **Step 2 · Phase 1A：Android 工程脚手架 + `Matcha ZH-EN` 端侧流式起播（2–3 天）**
   - 初始化 `apps/alphago-android`（Kotlin + Compose Material 3 + `libs.versions.toml`）；
   - 集成 `sherpa-onnx` AAR + `SherpaTtsEngine` + `PcmStreamPlayer`（`AudioTrack`）+ `SpeechSanitizer`；
   - 实现首版 **TTS 演练场界面**：输入中英混合长文 / Markdown 代码回复 → 流式分句边合成边播报 + 实时声波 + 0ms 打断按钮 + 实测显示首音延迟与 RTF！
3. **Step 3 · Phase 1B：模型管理 + `Kokoro v1.1-zh` 多音色 + 息屏播报（2–3 天）**
   - 增加 `ModelRepository` 支持按需下载/切换 `Matcha ZH-EN` 与 `Kokoro v1.1-zh (FP16)`，支持 103 音色试听、语速调节与 `ForegroundService` 后台锁屏续播。
4. **Step 4 · Phase 2：纯端侧 ASR/VAD + 对接 Alpha Agent 语音对话（1–2 周）**
   - 复用同一个 `sherpa-onnx` 开启端侧 **Silero VAD + SenseVoice/Paraformer 中英混读 ASR**；
   - 补上轻量 `AlphaAgentClient`（纯文本连接 `@alpha/adk` / `alphacode-app-server` 鉴权网关），跑通 **“说话 → 本地识别 → 文本请求 Alpha Agent → `model.delta` 实时分句 → 本地 TTS 边吐边念 → 随时插话 `agent.steer()` 打断”** 全链路闭环。
