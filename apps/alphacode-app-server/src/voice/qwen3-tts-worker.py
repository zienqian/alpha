import base64
from collections import deque
import gc
import json
import os
import sys
import time
import traceback

import numpy as np

RPC_OUT = sys.stdout


def emit(payload: dict) -> None:
    RPC_OUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    RPC_OUT.flush()


def _stdin_has_data() -> bool:
    """Non-blocking check whether stdin pipe has unread bytes (zero threads, zero Windows DLL deadlocks)."""
    try:
        if os.name == "nt":
            import ctypes
            import msvcrt

            handle = msvcrt.get_osfhandle(sys.stdin.fileno())
            avail = ctypes.c_ulong(0)
            ok = ctypes.windll.kernel32.PeekNamedPipe(
                ctypes.c_void_p(handle), None, 0, None, ctypes.byref(avail), None
            )
            return bool(ok and avail.value > 0)
        import select

        readable, _, _ = select.select([sys.stdin], [], [], 0.0)
        return bool(readable)
    except Exception:
        return False


def _sample_topk_gpu(logits, top_k: int = 50, temperature: float = 0.9):
    import torch

    scaled = logits.float()
    if temperature is not None and temperature > 0.0 and temperature != 1.0:
        scaled = scaled / temperature
    if top_k is not None and top_k > 0 and top_k < scaled.shape[-1]:
        top_vals, top_idx = torch.topk(scaled, top_k, dim=-1)
        probs = torch.softmax(top_vals, dim=-1)
        picked = torch.multinomial(probs, num_samples=1)
        return top_idx.gather(-1, picked)
    probs = torch.softmax(scaled, dim=-1)
    return torch.multinomial(probs, num_samples=1)


def _audio_to_pcm16_b64(audio) -> str:
    if hasattr(audio, "detach"):
        audio = audio.detach().float().cpu().numpy()
    arr = np.asarray(audio, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return ""
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype("<i2")
    return base64.b64encode(pcm16.tobytes()).decode("ascii")


class FusedQwen3StreamingEngine:
    """
    Low-VRAM, single-launch CUDA Graph engine for Qwen3-TTS 0.6B CustomVoice:
    - Offloads 593.5 MB text_embedding to CPU (indexed once per utterance in ~0.05 ms).
    - Drops 75.1 MB unused speech_tokenizer.encoder (only needed for voice cloning).
    - Fuses all 15 CodePredictor steps + 16-codebook embedding sum + 28-layer Talker step
      + codec_head into ONE CUDA Graph (1 GPU launch per 12Hz frame instead of ~400).
    - Decodes audio incrementally using the causal 12Hz SpeechTokenizer decoder with
      left-context overlap so first audio arrives in ~500 ms with zero clicks/gaps.
    - Total GPU reserved VRAM stays ~1.55 GB on RTX 3050 4GB (leaving >1.2 GB free).
    """

    def __init__(self, qwen_model, device, dtype, max_talker_len: int = 320):
        import torch
        from transformers.cache_utils import StaticCache

        self.qwen_model = qwen_model
        self.inner = qwen_model.model
        self.talker = self.inner.talker
        self.tmodel = self.talker.model
        self.cp = self.talker.code_predictor
        self.codec_head = self.talker.codec_head
        self.talker_embed = self.talker.get_input_embeddings()
        self.speech_tokenizer = self.inner.speech_tokenizer
        self.decoder = self.speech_tokenizer.model.decoder
        self.total_upsample = int(getattr(self.decoder, "total_upsample", 1920))
        self.sample_rate = int(self.speech_tokenizer.get_output_sample_rate() or 24000)
        self.device = device
        self.dtype = dtype
        self.max_talker_len = max_talker_len

        self.eos_id = int(self.talker.config.codec_eos_token_id)
        self.vocab_size = int(self.talker.config.vocab_size)
        self.suppress_mask = torch.zeros(self.vocab_size, device=device, dtype=torch.bool)
        self.suppress_mask[self.vocab_size - 1024 : self.vocab_size] = True
        self.suppress_mask[self.eos_id] = False

        # Pre-allocate compact static caches & fused CUDA graph on one shared pool
        num_sub_steps = int(self.cp.config.num_code_groups) - 1  # 15
        max_cp_cache = num_sub_steps + 2
        min_val = torch.finfo(dtype).min

        self.shared_pool = torch.cuda.graph_pool_handle()
        self.cp_cache = StaticCache(
            config=self.cp.config,
            max_batch_size=1,
            max_cache_len=max_cp_cache,
            device=device,
            dtype=dtype,
        )
        self.t_cache = StaticCache(
            config=self.talker.config,
            max_batch_size=1,
            max_cache_len=max_talker_len,
            device=device,
            dtype=dtype,
        )

        cp_embeds = self.cp.model.get_input_embeddings()
        cp_proj = self.cp.small_to_mtp_projection
        cp_lm_heads = self.cp.lm_head
        cp_model = self.cp.model

        cp_pos0 = torch.tensor([[0, 1]], device=device, dtype=torch.long)
        cp_cpos0 = torch.tensor([0, 1], device=device, dtype=torch.long)
        cp_mask0 = torch.full((1, 1, 2, max_cp_cache), min_val, device=device, dtype=dtype)
        cp_mask0[0, 0, 0, 0] = 0
        cp_mask0[0, 0, 1, :2] = 0
        cp_mask0_dict = {"full_attention": cp_mask0}

        cp_pos_steps, cp_cpos_steps, cp_masks_steps = [], [], []
        for s in range(1, num_sub_steps):
            p = s + 1
            cp_pos_steps.append(torch.tensor([[p]], device=device, dtype=torch.long))
            cp_cpos_steps.append(torch.tensor([p], device=device, dtype=torch.long))
            mk = torch.full((1, 1, 1, max_cp_cache), min_val, device=device, dtype=dtype)
            mk[0, 0, 0, : p + 1] = 0
            cp_masks_steps.append({"full_attention": mk})

        t_arange = torch.arange(max_talker_len, device=device, dtype=torch.long).view(1, 1, 1, max_talker_len)
        t_zero = torch.tensor(0.0, device=device, dtype=dtype)
        t_neg = torch.tensor(min_val, device=device, dtype=dtype)

        self.s_tok0 = torch.zeros((1, 1), device=device, dtype=torch.long)
        self.s_past_hidden = torch.zeros((1, 1, self.talker.config.hidden_size), device=device, dtype=dtype)
        self.s_trailing_embed = torch.zeros((1, 1, self.talker.config.hidden_size), device=device, dtype=dtype)
        self.s_pos = torch.zeros((3, 1, 1), device=device, dtype=torch.long)
        self.s_cpos = torch.zeros((1,), device=device, dtype=torch.long)

        # Keep every tensor referenced inside the captured CUDA Graph alive on self
        # so CPython never frees their GPU buffers after __init__ returns!
        self._graph_keepalive = [
            cp_pos0,
            cp_cpos0,
            cp_mask0,
            cp_mask0_dict,
            cp_pos_steps,
            cp_cpos_steps,
            cp_masks_steps,
            t_arange,
            t_zero,
            t_neg,
        ]

        def _run_fused_step():
            last_id_hidden = self.talker_embed(self.s_tok0)
            cp_in0 = torch.cat((self.s_past_hidden, last_id_hidden), dim=1)
            x = cp_proj(cp_in0)
            out = cp_model(
                inputs_embeds=x,
                attention_mask=cp_mask0_dict,
                position_ids=cp_pos0,
                cache_position=cp_cpos0,
                past_key_values=self.cp_cache,
                use_cache=True,
            )
            tok = _sample_topk_gpu(cp_lm_heads[0](out.last_hidden_state[:, -1, :]), top_k=50, temperature=0.9)
            sub_tokens = [tok]
            embed_sum = last_id_hidden + cp_embeds[0](tok)
            for step in range(1, num_sub_steps):
                x = cp_proj(cp_embeds[step - 1](tok))
                out = cp_model(
                    inputs_embeds=x,
                    attention_mask=cp_masks_steps[step - 1],
                    position_ids=cp_pos_steps[step - 1],
                    cache_position=cp_cpos_steps[step - 1],
                    past_key_values=self.cp_cache,
                    use_cache=True,
                )
                tok = _sample_topk_gpu(cp_lm_heads[step](out.last_hidden_state[:, -1, :]), top_k=50, temperature=0.9)
                sub_tokens.append(tok)
                embed_sum = embed_sum + cp_embeds[step](tok)

            next_in = embed_sum + self.s_trailing_embed
            causal_mask = torch.where(t_arange <= self.s_cpos.view(1, 1, 1, 1), t_zero, t_neg)
            h = next_in
            pos_emb = self.tmodel.rotary_emb(h, self.s_pos)
            text_pos = self.s_pos[0]
            for layer in self.tmodel.layers:
                h = layer(
                    h,
                    attention_mask=causal_mask,
                    position_ids=text_pos,
                    past_key_values=self.t_cache,
                    output_attentions=False,
                    use_cache=True,
                    cache_position=self.s_cpos,
                    position_embeddings=pos_emb,
                )[0]
            h = self.tmodel.norm(h)
            next_logits = self.codec_head(h[:, -1, :])
            return torch.cat(sub_tokens, dim=-1), h, next_logits

        with torch.no_grad():
            stream = torch.cuda.Stream()
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream):
                for _ in range(2):
                    _ = _run_fused_step()
            torch.cuda.current_stream().wait_stream(stream)
            self.fused_graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.fused_graph, pool=self.shared_pool):
                self.out_sub_codes, self.out_hidden, self.out_logits = _run_fused_step()
            # Warm up speech_tokenizer decoder with a tiny 4-frame chunk matching first_chunk_frames
            # so cuDNN autotuning runs once during init rather than stalling the first live utterance.
            dummy_codes = torch.zeros((1, 16, 4), device=device, dtype=torch.long)
            _ = self.decoder(dummy_codes)
            torch.cuda.synchronize()
            # Pre-warm multi-token prefill + sampling + decode path once so the very first
            # live utterance hits ~275ms TTFA with zero cold JIT/cuBLAS kernel compilation stall.
            try:
                next(
                    self.stream_custom_voice(
                        text="好",
                        speaker="Serena",
                        language="Chinese",
                        first_chunk_frames=4,
                        chunk_frames=4,
                        left_context=4,
                    ),
                    None,
                )
            except Exception:
                pass
            torch.cuda.synchronize()

    def _prepare_custom_voice_inputs(self, text: str, speaker: str, language: str):
        import torch

        q = self.qwen_model
        inner = self.inner
        talker = self.talker
        cfg = inner.config
        tcfg = cfg.talker_config

        lang = (language or "Auto").strip()
        if lang.lower() == "auto":
            language_id = None
        else:
            language_id = tcfg.codec_language_id.get(lang.lower())

        spk_lower = (speaker or "Serena").strip().lower()
        if spk_lower not in tcfg.spk_id:
            spk_lower = next(iter(tcfg.spk_id.keys()))
        spk_id_val = tcfg.spk_id[spk_lower]
        dialect_lang = tcfg.spk_is_dialect.get(spk_lower, False)
        if dialect_lang and isinstance(dialect_lang, str) and lang.lower() in ("auto", "chinese"):
            language_id = tcfg.codec_language_id.get(dialect_lang.lower(), language_id)

        input_id = q._tokenize_texts([q._build_assistant_text(text)])[0].to(self.device)
        tts_ids = torch.tensor(
            [[cfg.tts_bos_token_id, cfg.tts_eos_token_id, cfg.tts_pad_token_id]],
            device=self.device,
            dtype=input_id.dtype,
        )
        tts_bos_embed, tts_eos_embed, tts_pad_embed = talker.text_projection(
            talker.get_text_embeddings()(tts_ids)
        ).chunk(3, dim=1)

        speaker_embed = talker.get_input_embeddings()(
            torch.tensor(spk_id_val, device=self.device, dtype=input_id.dtype)
        )

        if language_id is None:
            codec_prefill_list = [[tcfg.codec_nothink_id, tcfg.codec_think_bos_id, tcfg.codec_think_eos_id]]
        else:
            codec_prefill_list = [[tcfg.codec_think_id, tcfg.codec_think_bos_id, language_id, tcfg.codec_think_eos_id]]

        codec_emb_0 = talker.get_input_embeddings()(
            torch.tensor(codec_prefill_list, device=self.device, dtype=input_id.dtype)
        )
        codec_emb_1 = talker.get_input_embeddings()(
            torch.tensor([[tcfg.codec_pad_id, tcfg.codec_bos_id]], device=self.device, dtype=input_id.dtype)
        )
        codec_emb = torch.cat([codec_emb_0, speaker_embed.view(1, 1, -1), codec_emb_1], dim=1)

        role_emb = talker.text_projection(talker.get_text_embeddings()(input_id[:, :3]))
        prefix_emb = (
            torch.cat((tts_pad_embed.expand(-1, codec_emb.shape[1] - 2, -1), tts_bos_embed), dim=1)
            + codec_emb[:, :-1]
        )
        text_body = input_id[:, 3:-5]
        text_body_emb = torch.cat(
            (talker.text_projection(talker.get_text_embeddings()(text_body)), tts_eos_embed),
            dim=1,
        ) + talker.get_input_embeddings()(
            torch.tensor([[tcfg.codec_pad_id] * (text_body.shape[1] + 1)], device=self.device, dtype=input_id.dtype)
        )
        bos_emb = tts_pad_embed + talker.get_input_embeddings()(
            torch.tensor([[tcfg.codec_bos_id]], device=self.device, dtype=input_id.dtype)
        )

        talker_input_embeds = torch.cat((role_emb, prefix_emb, text_body_emb, bos_emb), dim=1)
        attention_mask = torch.ones((1, talker_input_embeds.shape[1]), device=self.device, dtype=torch.long)
        return talker_input_embeds, attention_mask, tts_pad_embed

    def _decode_slice(self, all_frames, start_idx: int, end_idx: int, left_context: int = 12) -> np.ndarray:
        import torch

        if end_idx <= start_idx:
            return np.zeros((0,), dtype=np.float32)
        ctx = min(left_context, start_idx)
        codes_slice = torch.cat(all_frames[start_idx - ctx : end_idx], dim=0)  # [T, 16]
        codes_bct = codes_slice.transpose(0, 1).unsqueeze(0).contiguous()  # [1, 16, T]
        wav = self.decoder(codes_bct).squeeze(0).squeeze(0)
        if ctx > 0:
            wav = wav[ctx * self.total_upsample :]
        return wav.detach().float().cpu().numpy()

    def stream_custom_voice(
        self,
        text: str,
        speaker: str,
        language: str = "Chinese",
        first_chunk_frames: int = 8,
        chunk_frames: int = 14,
        left_context: int = 12,
        is_cancelled=None,
    ):
        import torch

        with torch.no_grad():
            inputs_embeds, attention_mask, tts_pad_embed = self._prepare_custom_voice_inputs(
                text=text, speaker=speaker, language=language
            )
            seq_len = int(inputs_embeds.shape[1])
            max_steps = min(
                max(48, len(text) * 14),
                self.max_talker_len - seq_len - 1,
            )
            if max_steps <= 2:
                return

            self.t_cache.reset()
            self.talker.rope_deltas = None

            delta0 = (1 - attention_mask).sum(dim=-1).unsqueeze(1)
            position_ids, rope_deltas = self.talker.get_rope_index(attention_mask)
            rope_deltas = rope_deltas - delta0
            cpos = torch.arange(seq_len, device=self.device, dtype=torch.long)

            prefill_out = self.tmodel(
                input_ids=None,
                attention_mask=attention_mask,
                position_ids=position_ids,
                past_key_values=self.t_cache,
                inputs_embeds=inputs_embeds,
                use_cache=True,
                output_attentions=False,
                output_hidden_states=False,
                cache_position=cpos,
            )
            last_h = prefill_out.last_hidden_state[:, -1:, :]
            logits = self.codec_head(last_h[:, -1, :]).float()
            logits = logits.masked_fill(self.suppress_mask.unsqueeze(0), float("-inf"))
            logits[:, self.eos_id] = float("-inf")
            tok0 = _sample_topk_gpu(logits, top_k=50, temperature=0.9)

            seen_mask = torch.zeros((1, self.vocab_size), device=self.device, dtype=torch.bool)
            seen_mask.scatter_(1, tok0, True)

            self.s_past_hidden.copy_(last_h)
            self.s_trailing_embed.copy_(tts_pad_embed)
            pos_base = seq_len + int(rope_deltas.item())

            frames = []
            emitted_until = 0
            next_emit_at = first_chunk_frames
            rep_penalty = 1.05

            for step in range(max_steps):
                if is_cancelled is not None and is_cancelled():
                    return

                self.s_tok0.copy_(tok0)
                self.s_cpos.fill_(seq_len + step)
                self.s_pos.fill_(pos_base + step)
                self.fused_graph.replay()

                frame = torch.cat((tok0, self.out_sub_codes), dim=-1)  # [1, 16]
                frames.append(frame.clone())

                self.s_past_hidden.copy_(self.out_hidden)
                next_logits = self.out_logits.float()
                next_logits = torch.where(
                    seen_mask,
                    torch.where(next_logits < 0, next_logits * rep_penalty, next_logits / rep_penalty),
                    next_logits,
                )
                next_logits = next_logits.masked_fill(self.suppress_mask.unsqueeze(0), float("-inf"))
                if step + 1 < 2:
                    next_logits[:, self.eos_id] = float("-inf")
                tok0 = _sample_topk_gpu(next_logits, top_k=50, temperature=0.9)
                hit_eos = int(tok0.item()) == self.eos_id

                if not hit_eos:
                    seen_mask.scatter_(1, tok0, True)

                total_frames = len(frames)
                if hit_eos or total_frames >= next_emit_at or step == max_steps - 1:
                    audio_chunk = self._decode_slice(frames, emitted_until, total_frames, left_context=left_context)
                    emitted_until = total_frames
                    next_emit_at = total_frames + chunk_frames
                    if audio_chunk.size > 0:
                        yield audio_chunk
                if hit_eos:
                    break


def _stub_unused_audio_deps() -> None:
    """
    CustomVoice 12Hz streaming never calls voice-cloning / 25Hz audio loaders (sox, librosa,
    soundfile, torchaudio, onnxruntime). Installing a lightweight meta_path finder before
    importing `qwen_tts` avoids spawning `sox` subprocesses and saves ~6-8s of cold-start time.
    """
    import importlib.abc
    import importlib.machinery
    import types

    stub_roots = frozenset({"sox", "librosa", "soundfile", "onnxruntime", "torchaudio", "sklearn"})

    class _StubLoader(importlib.abc.Loader):
        def create_module(self, spec):
            mod = types.ModuleType(spec.name)
            mod.__spec__ = spec
            mod.__path__ = []
            mod.__getattr__ = lambda attr: type(attr, (), {}) if attr[:1].isupper() else None
            return mod

        def exec_module(self, _module):
            pass

    class _StubFinder(importlib.abc.MetaPathFinder):
        def __init__(self):
            self._loader = _StubLoader()

        def find_spec(self, fullname, path=None, target=None):
            if (
                fullname.split(".", 1)[0] in stub_roots
                or fullname == "qwen_tts.core.tokenizer_25hz.vq"
                or fullname.startswith("qwen_tts.core.tokenizer_25hz.vq.")
            ):
                return importlib.machinery.ModuleSpec(fullname, self._loader, is_package=True)
            return None

    sys.meta_path.insert(0, _StubFinder())


def _load_optimized_qwen3(model_dir: str):
    import torch
    import torch.nn as nn
    import torch.nn.functional as F

    if not torch.cuda.is_available():
        raise RuntimeError("QWEN3_INSUFFICIENT_VRAM")

    gpu_name = torch.cuda.get_device_name(0)
    try:
        free_bytes, total_bytes = torch.cuda.mem_get_info(0)
        total_vram_gb = total_bytes / (1024 ** 3)
        free_vram_gb = free_bytes / (1024 ** 3)
    except Exception:
        props = torch.cuda.get_device_properties(0)
        total_vram_gb = props.total_memory / (1024 ** 3)
        free_vram_gb = total_vram_gb

    # With CPU text_embedding offload (-593 MB) + unused encoder pruning (-75 MB) + compact
    # fused CUDA Graph (~1.55 GB total VRAM), 4GB RTX 3050 GPUs run with >1.2 GB free VRAM.
    # Only block GPUs below 3.5 GB total or with <1.65 GB currently free.
    if total_vram_gb < 3.5 or free_vram_gb < 1.65:
        raise RuntimeError("QWEN3_INSUFFICIENT_VRAM")

    import transformers  # noqa: F401 - load before stubbing so transformers import checks stay happy
    _stub_unused_audio_deps()
    from qwen_tts import Qwen3TTSModel

    class CpuTextEmbedding(nn.Module):
        def __init__(self, emb: nn.Embedding, target_device: torch.device):
            super().__init__()
            self.weight = emb.weight.detach()
            self.target_device = target_device

        def forward(self, input_ids: torch.Tensor) -> torch.Tensor:
            return F.embedding(input_ids.to("cpu"), self.weight).to(self.target_device, non_blocking=True)

    device = torch.device("cuda:0")
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16

    # Load onto CPU first so the 593.5 MB text_embedding & 75.1 MB encoder never fragment GPU VRAM.
    load_kwargs = {"device_map": "cpu", "dtype": dtype, "attn_implementation": "sdpa", "low_cpu_mem_usage": True}
    try:
        model = Qwen3TTSModel.from_pretrained(model_dir, **load_kwargs)
    except Exception:
        load_kwargs.pop("attn_implementation", None)
        model = Qwen3TTSModel.from_pretrained(model_dir, **load_kwargs)

    talker = model.model.talker
    cpu_text_emb = CpuTextEmbedding(talker.model.text_embedding, device)
    talker.model.text_embedding = nn.Identity()

    st_inner = getattr(model.model.speech_tokenizer, "model", None)
    if st_inner is not None:
        if hasattr(st_inner, "encoder"):
            st_inner.encoder = None
        st_inner.to(device, non_blocking=True)
        model.model.speech_tokenizer.device = device

    model.model.to(device, non_blocking=True)
    torch.cuda.synchronize()
    model.device = device
    talker.model.text_embedding = cpu_text_emb

    engine = FusedQwen3StreamingEngine(model, device=device, dtype=dtype, max_talker_len=320)
    torch.cuda.empty_cache()

    device_label = f"cuda:0 ({gpu_name} · 流式 CUDA Graph)"
    return model, engine, device_label


def main() -> None:
    global RPC_OUT
    RPC_OUT = sys.stdout
    sys.stdout = sys.stderr
    os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    stdin_bin = sys.stdin.buffer
    pending_cmds: deque[dict] = deque()
    cancelled_ids: set[str] = set()

    def _drain_available_stdin() -> None:
        while _stdin_has_data():
            raw_bytes = stdin_bin.readline()
            if not raw_bytes:
                return
            line = raw_bytes.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
            if msg.get("cmd") == "cancel":
                target_id = msg.get("targetId")
                if isinstance(target_id, str) and target_id:
                    cancelled_ids.add(target_id)
                emit({"id": msg.get("id"), "ok": True})
            else:
                pending_cmds.append(msg)

    model = None
    engine: FusedQwen3StreamingEngine | None = None
    device_label = "cpu"
    sample_rate = 24000
    supported_speakers: list[str] = []

    while True:
        if pending_cmds:
            req = pending_cmds.popleft()
        else:
            raw_bytes = stdin_bin.readline()
            if not raw_bytes:
                break
            line = raw_bytes.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except Exception:
                continue
            if req.get("cmd") == "cancel":
                target_id = req.get("targetId")
                if isinstance(target_id, str) and target_id:
                    cancelled_ids.add(target_id)
                emit({"id": req.get("id"), "ok": True})
                continue

        req_id = req.get("id")
        cmd = req.get("cmd")
        try:
            if cmd == "ping":
                emit({"id": req_id, "ok": True, "device": device_label})
                continue

            if cmd == "shutdown":
                engine = None
                if model is not None:
                    del model
                    model = None
                    try:
                        import torch

                        gc.collect()
                        if torch.cuda.is_available():
                            torch.cuda.empty_cache()
                    except Exception:
                        pass
                emit({"id": req_id, "ok": True})
                break

            if cmd == "init":
                model_dir = req["modelDir"]
                t0 = time.perf_counter()
                model, engine, device_label = _load_optimized_qwen3(model_dir)
                sample_rate = engine.sample_rate
                try:
                    supported_speakers = list(model.get_supported_speakers() or [])
                except Exception:
                    supported_speakers = []
                load_ms = int((time.perf_counter() - t0) * 1000)
                emit({
                    "id": req_id,
                    "ok": True,
                    "device": device_label,
                    "loadMs": load_ms,
                    "sampleRate": sample_rate,
                    "speakers": supported_speakers,
                })
                continue

            if cmd in ("synthesize", "synthesize_stream"):
                if engine is None:
                    emit({"id": req_id, "ok": False, "error": "MODEL_NOT_LOADED"})
                    continue

                text = str(req.get("text") or "").strip()
                speaker = str(req.get("speaker") or "Serena")
                language = str(req.get("language") or "Chinese")

                def _is_cancelled() -> bool:
                    _drain_available_stdin()
                    return isinstance(req_id, str) and req_id in cancelled_ids

                if not text:
                    if cmd == "synthesize_stream":
                        emit({"id": req_id, "ok": True, "event": "done", "sampleRate": sample_rate, "inferenceMs": 0})
                    else:
                        emit({
                            "id": req_id,
                            "ok": True,
                            "sampleRate": sample_rate,
                            "pcm16Base64": "",
                            "inferenceMs": 0,
                            "device": device_label,
                        })
                    continue

                t0 = time.perf_counter()
                if cmd == "synthesize_stream":
                    chunk_index = 0
                    ttfa_ms = 0
                    for audio_chunk in engine.stream_custom_voice(
                        text=text,
                        speaker=speaker,
                        language=language,
                        first_chunk_frames=4,
                        chunk_frames=10,
                        left_context=10,
                        is_cancelled=_is_cancelled,
                    ):
                        if _is_cancelled():
                            break
                        b64 = _audio_to_pcm16_b64(audio_chunk)
                        if not b64:
                            continue
                        if chunk_index == 0:
                            ttfa_ms = int((time.perf_counter() - t0) * 1000)
                        emit({
                            "id": req_id,
                            "ok": True,
                            "event": "chunk",
                            "chunkIndex": chunk_index,
                            "sampleRate": sample_rate,
                            "pcm16Base64": b64,
                        })
                        chunk_index += 1
                    infer_ms = int((time.perf_counter() - t0) * 1000)
                    if isinstance(req_id, str):
                        cancelled_ids.discard(req_id)
                    emit({
                        "id": req_id,
                        "ok": True,
                        "event": "done",
                        "sampleRate": sample_rate,
                        "inferenceMs": infer_ms,
                        "ttfaMs": ttfa_ms,
                        "device": device_label,
                    })
                    continue

                # Non-streaming full synthesis (reuses the same fused CUDA Graph engine!)
                chunks = list(
                    engine.stream_custom_voice(
                        text=text,
                        speaker=speaker,
                        language=language,
                        first_chunk_frames=32,
                        chunk_frames=32,
                        left_context=12,
                        is_cancelled=_is_cancelled,
                    )
                )
                if isinstance(req_id, str):
                    cancelled_ids.discard(req_id)
                audio = np.concatenate(chunks, axis=0) if chunks else np.zeros((0,), dtype=np.float32)
                pcm_b64 = _audio_to_pcm16_b64(audio)
                infer_ms = int((time.perf_counter() - t0) * 1000)
                emit({
                    "id": req_id,
                    "ok": True,
                    "sampleRate": sample_rate,
                    "pcm16Base64": pcm_b64,
                    "inferenceMs": infer_ms,
                    "device": device_label,
                })
                continue

            emit({"id": req_id, "ok": False, "error": f"UNKNOWN_CMD:{cmd}"})
        except Exception as exc:
            err_msg = str(exc)
            if err_msg != "QWEN3_INSUFFICIENT_VRAM":
                sys.stderr.write(traceback.format_exc() + "\n")
                sys.stderr.flush()
            emit({"id": req_id, "ok": False, "error": err_msg})


if __name__ == "__main__":
    main()
