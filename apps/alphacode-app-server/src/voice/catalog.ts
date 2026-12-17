import type { VoiceModelSpec, VoiceSettings } from "./contracts";

export const DEFAULT_TTS_MODEL_ID = "matcha-icefall-zh-en";
export const KOKORO_TTS_MODEL_ID = "kokoro-multi-lang-v1_1";
export const QWEN3_CUSTOM_TTS_MODEL_ID = "qwen3-tts-0.6b-custom";
export const DEFAULT_ASR_MODEL_ID = "sense-voice-zh-en";

const SHERPA_RELEASE_BASE = "https://github.com/k2-fsa/sherpa-onnx/releases/download";
const MODELSCOPE_SHERPA_BASE = "https://www.modelscope.cn/models/gomodels/sherpa/resolve/master";
const MODELSCOPE_SENSEVOICE_BASE = "https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master";
const MODELSCOPE_KOKORO_BASE = "https://www.modelscope.cn/models/journey0ad/kokoro-multi-lang-v1_1/resolve/master";
const MODELSCOPE_QWEN3_CUSTOM_BASE = "https://www.modelscope.cn/models/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice/resolve/master";
const HF_QWEN3_CUSTOM_BASE = "https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice/resolve/main";

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  ttsModelId: DEFAULT_TTS_MODEL_ID,
  asrModelId: DEFAULT_ASR_MODEL_ID,
  speakerId: 0,
  speed: 1.05,
  instruct: "用轻松、自然、像熟人打电话聊天的口吻说",
  autoSpeakNotices: true,
};

export const VOICE_MODEL_CATALOG: readonly VoiceModelSpec[] = [
  {
    id: DEFAULT_TTS_MODEL_ID,
    kind: "tts",
    engine: "matcha",
    name: "Matcha ZH-EN",
    description: "轻量纯 CPU 极速端侧 TTS（默认推荐 · 0 显存占用 · ~105MB · 毫秒级秒出声不卡顿）",
    sizeMb: 105,
    recommended: true,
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
    id: KOKORO_TTS_MODEL_ID,
    kind: "tts",
    engine: "kokoro",
    name: "Kokoro v1.1-zh",
    description: "端侧高拟人多音色 TTS（0 显存占用 · 10 种精选男女中英音色 · 纯 CPU 流畅运行）",
    sizeMb: 340,
    recommended: false,
    defaultSpeakerId: 45,
    // Curated Chinese & English speaker IDs in kokoro-multi-lang-v1_1 (total 103 speakers:
    // 0-44 English, 45-102 Chinese zf/zm voices).
    speakers: [
      { id: 45, label: "晓夏（中文女声 · 柔和）", lang: "zh-en", gender: "female" },
      { id: 46, label: "晓语（中文女声 · 清亮）", lang: "zh-en", gender: "female" },
      { id: 47, label: "晓晴（中文女声 · 活泼）", lang: "zh-en", gender: "female" },
      { id: 48, label: "晓岚（中文女声 · 温润）", lang: "zh-en", gender: "female" },
      { id: 50, label: "云扬（中文男声 · 沉稳）", lang: "zh-en", gender: "male" },
      { id: 51, label: "云泽（中文男声 · 自然）", lang: "zh-en", gender: "male" },
      { id: 52, label: "云枫（中文男声 · 磁性）", lang: "zh-en", gender: "male" },
      { id: 3, label: "Bella (US Female)", lang: "en", gender: "female" },
      { id: 0, label: "Alloy / Heart (US Female)", lang: "en", gender: "female" },
      { id: 11, label: "Michael (US Male)", lang: "en", gender: "male" },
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
    id: QWEN3_CUSTOM_TTS_MODEL_ID,
    kind: "tts",
    engine: "qwen3-custom",
    name: "Qwen3-TTS 0.6B CustomVoice",
    description: "阿里千问真人感端侧语音（单图融合 CUDA Graph 流式秒出声 · 仅占 ~1.5GB 显存 · 4GB RTX 显卡流畅运行 · 9 大精品音色）",
    sizeMb: 2380,
    recommended: false,
    supportsInstruct: false,
    defaultSpeakerId: 0,
    speakers: [
      { id: 0, voiceKey: "Serena", label: "Serena（温柔亲切女声 · 中文）", lang: "zh-en", gender: "female" },
      { id: 1, voiceKey: "Vivian", label: "Vivian（明亮活泼女声 · 中文）", lang: "zh-en", gender: "female" },
      { id: 2, voiceKey: "Uncle_Fu", label: "Uncle Fu（沉稳醇厚男声 · 中文）", lang: "zh-en", gender: "male" },
      { id: 3, voiceKey: "Dylan", label: "Dylan（自然北京男声 · 中文）", lang: "zh-en", gender: "male" },
      { id: 4, voiceKey: "Eric", label: "Eric（幽默川味男声 · 中文）", lang: "zh-en", gender: "male" },
      { id: 5, voiceKey: "Ryan", label: "Ryan（动感英文男声）", lang: "en", gender: "male" },
      { id: 6, voiceKey: "Aiden", label: "Aiden（阳光英文男声）", lang: "en", gender: "male" },
      { id: 7, voiceKey: "Ono_Anna", label: "Ono Anna（温柔日语女声）", lang: "zh-en", gender: "female" },
      { id: 8, voiceKey: "Sohee", label: "Sohee（温暖韩语女声）", lang: "zh-en", gender: "female" },
    ],
    artifacts: [
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/config.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/config.json`],
        filename: "config.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/generation_config.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/generation_config.json`],
        filename: "generation_config.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/preprocessor_config.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/preprocessor_config.json`],
        filename: "preprocessor_config.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/tokenizer_config.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/tokenizer_config.json`],
        filename: "tokenizer_config.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/vocab.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/vocab.json`],
        filename: "vocab.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/merges.txt`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/merges.txt`],
        filename: "merges.txt",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/model.safetensors`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/model.safetensors`],
        filename: "model.safetensors",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/speech_tokenizer/config.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/speech_tokenizer/config.json`],
        filename: "speech_tokenizer_config.json",
        targetPath: "speech_tokenizer/config.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/speech_tokenizer/preprocessor_config.json`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/speech_tokenizer/preprocessor_config.json`],
        filename: "speech_tokenizer_preprocessor_config.json",
        targetPath: "speech_tokenizer/preprocessor_config.json",
      },
      {
        url: `${MODELSCOPE_QWEN3_CUSTOM_BASE}/speech_tokenizer/model.safetensors`,
        fallbackUrls: [`${HF_QWEN3_CUSTOM_BASE}/speech_tokenizer/model.safetensors`],
        filename: "speech_tokenizer_model.safetensors",
        targetPath: "speech_tokenizer/model.safetensors",
      },
    ],
    requiredFiles: [
      "config.json",
      "model.safetensors",
      "speech_tokenizer/config.json",
      "speech_tokenizer/model.safetensors",
    ],
  },
  {
    id: DEFAULT_ASR_MODEL_ID,
    kind: "asr",
    engine: "sense-voice",
    name: "SenseVoice 中英识别",
    description: "端侧离线多语种语音识别（中英混读 + 自动标点，毫秒级识别）",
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
];

export function findVoiceModelSpec(id: string): VoiceModelSpec | undefined {
  return VOICE_MODEL_CATALOG.find(item => item.id === id);
}
