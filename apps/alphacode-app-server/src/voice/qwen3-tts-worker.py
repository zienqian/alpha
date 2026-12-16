import base64
import json
import os
import sys
import time
import traceback
import types

import numpy as np

RPC_OUT = sys.stdout


def emit(payload: dict) -> None:
    RPC_OUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    RPC_OUT.flush()


def _sample_logits(logits, do_sample: bool, top_k, top_p, temperature):
    import torch

    if not do_sample:
        return torch.argmax(logits, dim=-1, keepdim=True)
    if temperature is not None and temperature > 0 and temperature != 1.0:
        logits = logits / temperature
    if top_k is not None and top_k > 0 and top_k < logits.shape[-1]:
        top_vals, _ = torch.topk(logits, top_k, dim=-1)
        logits = logits.masked_fill(logits < top_vals[..., -1:], float("-inf"))
    if top_p is not None and 0.0 < top_p < 1.0:
        sorted_logits, sorted_indices = torch.sort(logits, descending=True, dim=-1)
        probs = torch.softmax(sorted_logits, dim=-1)
        cum_probs = torch.cumsum(probs, dim=-1)
        remove = cum_probs > top_p
        remove[..., 1:] = remove[..., :-1].clone()
        remove[..., 0] = False
        sorted_logits = sorted_logits.masked_fill(remove, float("-inf"))
        probs = torch.softmax(sorted_logits, dim=-1)
        idx = torch.multinomial(probs, num_samples=1)
        return sorted_indices.gather(-1, idx)
    probs = torch.softmax(logits, dim=-1)
    return torch.multinomial(probs, num_samples=1)


def _install_cuda_graph_accelerator(qwen_model, device, dtype) -> bool:
    """
    Capture both Qwen3-TTS autoregressive loops into CUDA Graphs using a shared
    memory pool so Windows WDDM kernel-launch overhead is eliminated (~3x faster
    end-to-end on RTX 3050 4GB while staying well within VRAM limits).
    """
    import torch
    from transformers.cache_utils import StaticCache
    from transformers.modeling_outputs import BaseModelOutputWithPast

    talker = getattr(getattr(qwen_model, "model", None), "talker", None)
    cp = getattr(talker, "code_predictor", None)
    tmodel = getattr(talker, "model", None)
    if talker is None or cp is None or tmodel is None:
        return False

    shared_pool = torch.cuda.graph_pool_handle()
    min_val = torch.finfo(dtype).min

    # --- 1. Code predictor (15 fixed autoregressive sub-codebook steps) ---
    embed_list = cp.model.get_input_embeddings()
    proj = cp.small_to_mtp_projection
    lm_heads = cp.lm_head
    cp_model = cp.model
    max_steps = cp.config.num_code_groups - 1
    max_cp_cache = max_steps + 2

    cp_cache = StaticCache(
        config=cp.config,
        max_batch_size=1,
        max_cache_len=max_cp_cache,
        device=device,
        dtype=dtype,
    )
    pos0 = torch.tensor([[0, 1]], device=device, dtype=torch.long)
    cpos0 = torch.tensor([0, 1], device=device, dtype=torch.long)
    mask0 = torch.full((1, 1, 2, max_cp_cache), min_val, device=device, dtype=dtype)
    mask0[0, 0, 0, 0] = 0
    mask0[0, 0, 1, :2] = 0
    mask0_dict = {"full_attention": mask0}

    pos_step = []
    cpos_step = []
    masks_step = []
    for step in range(1, max_steps):
        pos = step + 1
        pos_step.append(torch.tensor([[pos]], device=device, dtype=torch.long))
        cpos_step.append(torch.tensor([pos], device=device, dtype=torch.long))
        mk = torch.full((1, 1, 1, max_cp_cache), min_val, device=device, dtype=dtype)
        mk[0, 0, 0, : pos + 1] = 0
        masks_step.append({"full_attention": mk})

    cp_graphs = {}
    orig_cp_generate = cp.generate

    def _run_cp_body(static_in, do_sample, top_k, top_p, temperature):
        x = proj(static_in)
        out = cp_model(
            inputs_embeds=x,
            attention_mask=mask0_dict,
            position_ids=pos0,
            cache_position=cpos0,
            past_key_values=cp_cache,
            use_cache=True,
        )
        tok = _sample_logits(
            lm_heads[0](out.last_hidden_state[:, -1, :]),
            do_sample,
            top_k,
            top_p,
            temperature,
        )
        tokens = [tok]
        for step in range(1, max_steps):
            x = proj(embed_list[step - 1](tok))
            out = cp_model(
                inputs_embeds=x,
                attention_mask=masks_step[step - 1],
                position_ids=pos_step[step - 1],
                cache_position=cpos_step[step - 1],
                past_key_values=cp_cache,
                use_cache=True,
            )
            tok = _sample_logits(
                lm_heads[step](out.last_hidden_state[:, -1, :]),
                do_sample,
                top_k,
                top_p,
                temperature,
            )
            tokens.append(tok)
        return torch.cat(tokens, dim=-1)

    def _fast_cp_generate(
        inputs_embeds,
        max_new_tokens=max_steps,
        do_sample=True,
        top_p=1.0,
        top_k=50,
        temperature=0.9,
        **kwargs,
    ):
        if inputs_embeds.shape[0] != 1 or inputs_embeds.shape[1] != 2 or max_new_tokens != max_steps:
            return orig_cp_generate(
                inputs_embeds=inputs_embeds,
                max_new_tokens=max_new_tokens,
                do_sample=do_sample,
                top_p=top_p,
                top_k=top_k,
                temperature=temperature,
                **kwargs,
            )
        key = (inputs_embeds.shape[2], bool(do_sample), top_k, top_p, temperature)
        if key not in cp_graphs:
            static_in = inputs_embeds.clone()
            stream = torch.cuda.Stream()
            stream.wait_stream(torch.cuda.current_stream())
            with torch.cuda.stream(stream):
                for _ in range(3):
                    _ = _run_cp_body(static_in, do_sample, top_k, top_p, temperature)
            torch.cuda.current_stream().wait_stream(stream)
            graph = torch.cuda.CUDAGraph()
            with torch.cuda.graph(graph, pool=shared_pool):
                static_out = _run_cp_body(static_in, do_sample, top_k, top_p, temperature)
            cp_graphs[key] = (graph, static_in, static_out)
        graph, static_in, static_out = cp_graphs[key]
        static_in.copy_(inputs_embeds)
        graph.replay()
        return types.SimpleNamespace(sequences=static_out.clone())

    cp.generate = _fast_cp_generate

    # Pre-capture the default subtalker CUDA Graph during init so the very first utterance has zero capture stall.
    try:
        dummy_cp_in = torch.zeros((1, 2, talker.config.hidden_size), device=device, dtype=dtype)
        with torch.inference_mode():
            _fast_cp_generate(dummy_cp_in, max_new_tokens=max_steps, do_sample=True, top_p=1.0, top_k=50, temperature=0.9)
    except Exception:
        pass

    # --- 2. Outer talker single-token decode step (StaticCache max_len=512 -> ~38s audio) ---
    max_talker_len = 512
    t_cache = StaticCache(
        config=talker.config,
        max_batch_size=1,
        max_cache_len=max_talker_len,
        device=device,
        dtype=dtype,
    )
    t_arange = torch.arange(max_talker_len, device=device, dtype=torch.long).view(1, 1, 1, max_talker_len)
    t_static_embeds = torch.zeros((1, 1, talker.config.hidden_size), device=device, dtype=dtype)
    t_static_pos = torch.zeros((3, 1, 1), device=device, dtype=torch.long)
    t_static_cpos = torch.zeros((1,), device=device, dtype=torch.long)
    t_zero = torch.tensor(0.0, device=device, dtype=dtype)
    t_neg = torch.tensor(min_val, device=device, dtype=dtype)

    def _run_talker_decode():
        causal_mask = torch.where(t_arange <= t_static_cpos.view(1, 1, 1, 1), t_zero, t_neg)
        h = t_static_embeds
        pos_emb = tmodel.rotary_emb(h, t_static_pos)
        text_pos = t_static_pos[0]
        for layer in tmodel.layers:
            h = layer(
                h,
                attention_mask=causal_mask,
                position_ids=text_pos,
                past_key_values=t_cache,
                output_attentions=False,
                use_cache=True,
                cache_position=t_static_cpos,
                position_embeddings=pos_emb,
            )[0]
        return tmodel.norm(h)

    stream2 = torch.cuda.Stream()
    stream2.wait_stream(torch.cuda.current_stream())
    with torch.cuda.stream(stream2):
        for _ in range(3):
            _ = _run_talker_decode()
    torch.cuda.current_stream().wait_stream(stream2)
    t_graph = torch.cuda.CUDAGraph()
    with torch.cuda.graph(t_graph, pool=shared_pool):
        t_static_out = _run_talker_decode()

    t_active = [False]
    orig_tmodel_fwd = tmodel.forward

    def _fast_tmodel_fwd(
        input_ids=None,
        attention_mask=None,
        position_ids=None,
        past_key_values=None,
        inputs_embeds=None,
        use_cache=None,
        output_attentions=None,
        output_hidden_states=None,
        cache_position=None,
        **kwargs,
    ):
        if (
            use_cache
            and inputs_embeds is not None
            and inputs_embeds.shape[0] == 1
            and not output_attentions
            and not output_hidden_states
        ):
            seq_len = inputs_embeds.shape[1]
            if seq_len > 1:
                if seq_len < max_talker_len - 16:
                    t_cache.reset()
                    t_active[0] = True
                    cpos = torch.arange(seq_len, device=device, dtype=torch.long)
                    out = orig_tmodel_fwd(
                        input_ids=None,
                        attention_mask=attention_mask,
                        position_ids=position_ids,
                        past_key_values=t_cache,
                        inputs_embeds=inputs_embeds,
                        use_cache=True,
                        output_attentions=False,
                        output_hidden_states=False,
                        cache_position=cpos,
                        **kwargs,
                    )
                    return BaseModelOutputWithPast(
                        last_hidden_state=out.last_hidden_state,
                        past_key_values=past_key_values,
                    )
                t_active[0] = False
            elif seq_len == 1 and t_active[0] and cache_position is not None:
                pos_val = int(cache_position[0].item())
                if pos_val < max_talker_len:
                    t_static_embeds.copy_(inputs_embeds)
                    if position_ids.ndim == 2:
                        t_static_pos.copy_(position_ids[None, ...].expand(3, 1, 1))
                    elif position_ids.shape[0] == 4:
                        t_static_pos.copy_(position_ids[1:])
                    else:
                        t_static_pos.copy_(position_ids)
                    t_static_cpos.copy_(cache_position)
                    t_graph.replay()
                    return BaseModelOutputWithPast(
                        last_hidden_state=t_static_out.clone(),
                        past_key_values=past_key_values,
                    )
                t_active[0] = False
        return orig_tmodel_fwd(
            input_ids=input_ids,
            attention_mask=attention_mask,
            position_ids=position_ids,
            past_key_values=past_key_values,
            inputs_embeds=inputs_embeds,
            use_cache=use_cache,
            output_attentions=output_attentions,
            output_hidden_states=output_hidden_states,
            cache_position=cache_position,
            **kwargs,
        )

    tmodel.forward = _fast_tmodel_fwd
    return True


def main() -> None:
    global RPC_OUT
    # Keep real stdout strictly reserved for JSON-RPC frames; redirect all third-party prints to stderr.
    RPC_OUT = sys.stdout
    sys.stdout = sys.stderr
    os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

    model = None
    device_label = "cpu"
    sample_rate = 24000
    supported_speakers: list[str] = []

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            cmd = req.get("cmd")

            if cmd == "ping":
                emit({"id": req_id, "ok": True, "device": device_label})
                continue

            if cmd == "shutdown":
                if model is not None:
                    del model
                    model = None
                    try:
                        import torch
                        if torch.cuda.is_available():
                            torch.cuda.empty_cache()
                    except Exception:
                        pass
                emit({"id": req_id, "ok": True})
                break

            if cmd == "init":
                model_dir = req["modelDir"]
                import torch
                from qwen_tts import Qwen3TTSModel

                use_cuda = torch.cuda.is_available()
                if use_cuda:
                    gpu_name = torch.cuda.get_device_name(0)
                    supports_bf16 = torch.cuda.is_bf16_supported()
                    dtype = torch.bfloat16 if supports_bf16 else torch.float32
                    device_map = "cuda:0"
                    device_label = f"cuda:0 ({gpu_name})"
                else:
                    dtype = torch.float32
                    device_map = "cpu"
                    device_label = "cpu"

                t0 = time.perf_counter()
                load_kwargs = {
                    "device_map": device_map,
                    "dtype": dtype,
                }
                if use_cuda:
                    load_kwargs["attn_implementation"] = "sdpa"
                try:
                    model = Qwen3TTSModel.from_pretrained(model_dir, **load_kwargs)
                except Exception:
                    load_kwargs.pop("attn_implementation", None)
                    model = Qwen3TTSModel.from_pretrained(model_dir, **load_kwargs)

                if use_cuda:
                    try:
                        if _install_cuda_graph_accelerator(model, torch.device("cuda:0"), dtype):
                            device_label = f"cuda:0 ({gpu_name} · CUDA Graph)"
                    except Exception:
                        sys.stderr.write("CUDA Graph acceleration skipped:\n" + traceback.format_exc() + "\n")
                        sys.stderr.flush()
                    torch.cuda.empty_cache()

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

            if cmd == "synthesize":
                if model is None:
                    emit({"id": req_id, "ok": False, "error": "MODEL_NOT_LOADED"})
                    continue

                import torch

                text = str(req.get("text") or "").strip()
                if not text:
                    emit({
                        "id": req_id,
                        "ok": True,
                        "sampleRate": sample_rate,
                        "pcm16Base64": "",
                        "inferenceMs": 0,
                        "device": device_label,
                    })
                    continue

                speaker = str(req.get("speaker") or "Serena")
                instruct = str(req.get("instruct") or "").strip()
                language = str(req.get("language") or "Auto")

                t0 = time.perf_counter()
                with torch.inference_mode():
                    wavs, sr = model.generate_custom_voice(
                        text=text,
                        language=language,
                        speaker=speaker,
                        instruct=instruct if instruct else "",
                    )

                sample_rate = int(sr or 24000)
                audio = wavs[0] if isinstance(wavs, (list, tuple)) else wavs
                if hasattr(audio, "detach"):
                    audio = audio.detach().float().cpu().numpy()
                audio = np.asarray(audio, dtype=np.float32).reshape(-1)
                audio = np.clip(audio, -1.0, 1.0)
                pcm16 = (audio * 32767.0).astype("<i2")
                pcm_b64 = base64.b64encode(pcm16.tobytes()).decode("ascii")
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
            sys.stderr.write(traceback.format_exc() + "\n")
            sys.stderr.flush()
            emit({"id": req_id, "ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
