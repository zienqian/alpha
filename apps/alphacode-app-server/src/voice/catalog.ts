import type { VoiceModelSpec, VoiceSettings } from "./contracts";

export const KOKORO_TTS_MODEL_ID = "kokoro-multi-lang-v1_1";
export const MATCHA_TTS_MODEL_ID = "matcha-icefall-zh-en";
export const DEFAULT_TTS_MODEL_ID = KOKORO_TTS_MODEL_ID;
export const DEFAULT_ASR_MODEL_ID = "sense-voice-zh-en";
export const DEFAULT_VAD_MODEL_ID = "silero-vad";

const SHERPA_RELEASE_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const MODELSCOPE_SHERPA_BASE = "https://www.modelscope.cn/models/gomodels/sherpa/resolve/master";
const MODELSCOPE_SENSEVOICE_BASE = "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master";
const MODELSCOPE_KOKORO_BASE = "https://www.modelscope.cn/models/journey0ad/kokoro-multi-lang-v1_1/resolve/master";
const MODELSCOPE_SILERO_VAD_BASE = "https://www.modelscope.cn/models/pengzhendong/silero-vad/resolve/master";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  ttsModelId: DEFAULT_TTS_MODEL_ID,
  asrModelId: DEFAULT_ASR_MODEL_ID,
  vadModelId: DEFAULT_VAD_MODEL_ID,
  speakerId: 3,
  speed: 1.05,
  autoSpeakNotices: true,
};

export const VOICE_MODEL_CATALOG: readonly VoiceModelSpec[] = [
  {
    id: KOKORO_TTS_MODEL_ID,
    kind: "tts",
    engine: "kokoro",
    name: "Kokoro v1.1-zh",
    description: "端侧高拟人多音色 TTS（默认推荐 · 0 显存 · ~340MB · FP32 AVX2 2.5–3× 实时流畅不卡顿）",
    sizeMb: 340,
    recommended: true,
    defaultSpeakerId: 3,
    // kokoro-multi-lang-v1_1 speaker layout (103 speakers):
    // 0-2 English (af_maple, af_sol, bf_vale), 3-57 Mandarin female (zf_*), 58-102 Mandarin male (zm_*).
    speakers: [
      { id: 3, label: "晓晴（中文女声 · 自然默认）", lang: "zh-en", gender: "female" },
      { id: 45, label: "晓夏（中文女声 · 柔和）", lang: "zh-en", gender: "female" },
      { id: 46, label: "晓语（中文女声 · 清亮）", lang: "zh-en", gender: "female" },
      { id: 48, label: "晓岚（中文女声 · 温润）", lang: "zh-en", gender: "female" },
      { id: 58, label: "云扬（中文男声 · 沉稳）", lang: "zh-en", gender: "male" },
      { id: 60, label: "云泽（中文男声 · 自然）", lang: "zh-en", gender: "male" },
      { id: 62, label: "云枫（中文男声 · 磁性）", lang: "zh-en", gender: "male" },
      { id: 0, label: "Maple (US Female)", lang: "en", gender: "female" },
      { id: 1, label: "Sol (US Female)", lang: "en", gender: "female" },
      { id: 2, label: "Vale (UK Female)", lang: "en", gender: "female" },
    ],
    artifacts: [
      {
        url: `${MODELSCOPE_KOKORO_BASE}/model.onnx`,
        filename: "model.onnx",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/voices.bin`,
        filename: "voices.bin",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/tokens.txt`,
        filename: "tokens.txt",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/lexicon-us-en.txt`,
        filename: "lexicon-us-en.txt",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/lexicon-zh.txt`,
        filename: "lexicon-zh.txt",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/phone-zh.fst`,
        filename: "phone-zh.fst",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/date-zh.fst`,
        filename: "date-zh.fst",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/number-zh.fst`,
        filename: "number-zh.fst",
      },
    ],
    requiredFiles: [
      "model.onnx",
      "voices.bin",
      "tokens.txt",
      "lexicon-us-en.txt",
      "lexicon-zh.txt",
    ],
  },
  {
    id: MATCHA_TTS_MODEL_ID,
    kind: "tts",
    engine: "matcha",
    name: "Matcha ZH-EN",
    description: "极轻极速纯 CPU 端侧 TTS（0 显存 · ~105MB · 30× 实时毫秒级秒出声）",
    sizeMb: 105,
    recommended: false,
    defaultSpeakerId: 0,
    speakers: [
      { id: 0, label: "默认女声（中英混读）", lang: "zh-en", gender: "female" },
    ],
    artifacts: [
      {
        url: `${SHERPA_RELEASE_BASE}/tts-models/matcha-icefall-zh-en.tar.bz2`,
        filename: "matcha-icefall-zh-en.tar.bz2",
        archive: "tar.bz2",
        stripRootDir: "matcha-icefall-zh-en",
      },
      {
        url: `${MODELSCOPE_SHERPA_BASE}/matcha_tts_zh_en_20251010/vocos-16khz-univ.onnx`,
        fallbackUrls: [`${SHERPA_RELEASE_BASE}/vocoder-models/vocos-16khz-univ.onnx`],
        filename: "vocos-16khz-univ.onnx",
      },
      {
        url: `${MODELSCOPE_KOKORO_BASE}/lexicon-us-en.txt`,
        filename: "lexicon-us-en.txt",
      },
    ],
    requiredFiles: [
      "model-steps-3.onnx",
      "vocos-16khz-univ.onnx",
      "tokens.txt",
      "lexicon.txt",
      "lexicon-us-en.txt",
    ],
  },
  {
    id: DEFAULT_ASR_MODEL_ID,
    kind: "asr",
    engine: "sense-voice",
    name: "SenseVoice Small (INT8)",
    description: "端侧离线多语种语音识别（中英粤日韩 · INT8 量化 · 毫秒级识别）",
    sizeMb: 230,
    recommended: true,
    defaultSpeakerId: 0,
    speakers: [],
    artifacts: [
      {
        url: `${MODELSCOPE_SHERPA_BASE}/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/model.int8.onnx`,
        fallbackUrls: [`${MODELSCOPE_SENSEVOICE_BASE}/model.int8.onnx`],
        filename: "model.int8.onnx",
      },
      {
        url: `${MODELSCOPE_SHERPA_BASE}/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/tokens.txt`,
        fallbackUrls: [`${MODELSCOPE_SENSEVOICE_BASE}/tokens.txt`],
        filename: "tokens.txt",
      },
    ],
    requiredFiles: [
      "model.int8.onnx",
      "tokens.txt",
    ],
  },
  {
    id: DEFAULT_VAD_MODEL_ID,
    kind: "vad",
    engine: "silero-vad",
    name: "Silero VAD",
    description: "端侧神经网络人声端点检测（~2MB · 单线程 <1ms · 过滤键盘/风扇噪音，精准打断）",
    sizeMb: 2,
    recommended: true,
    defaultSpeakerId: 0,
    speakers: [],
    artifacts: [
      {
        url: `${MODELSCOPE_SILERO_VAD_BASE}/silero_vad.onnx`,
        fallbackUrls: [`${SHERPA_RELEASE_BASE}/asr-models/silero_vad.onnx`],
        filename: "silero_vad.onnx",
      },
    ],
    requiredFiles: [
      "silero_vad.onnx",
    ],
  },
];

export function findVoiceModelSpec(id: string): VoiceModelSpec | undefined {
  return VOICE_MODEL_CATALOG.find(item => item.id === id);
}
