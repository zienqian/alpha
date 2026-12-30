import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { render } from "./render";
import { DesktopModeOrb } from "@/features/desktop/desktop-mode-orb";
import { LiquidOrbCanvas } from "@/features/desktop/liquid-orb-canvas";
import * as desktopApi from "@/features/desktop/api";
import * as voiceApi from "@/features/personal/voice/api";
import { AudioCallEngine } from "@/features/personal/voice/audio-call-engine";
import type { DesktopWidgetEvent } from "@/components/desktop-titlebar";

vi.mock("@/features/desktop/api", () => ({
  streamDesktopTurn: vi.fn(),
  steerDesktopTurn: vi.fn(),
  cancelDesktopTurn: vi.fn().mockResolvedValue({ ok: true }),
  resetDesktopSession: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("@/features/personal/voice/api", () => ({
  fetchVoiceState: vi.fn(),
  runVoiceTurnStream: vi.fn(),
}));

const voiceEngineMocks = vi.hoisted(() => ({
  start: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => void>(),
  stopPlayback: vi.fn<() => void>(),
}));

vi.mock("@/features/personal/voice/audio-call-engine", () => ({
  AudioCallEngine: vi.fn(function MockAudioCallEngine() {
    return {
      start: voiceEngineMocks.start,
      close: voiceEngineMocks.close,
      stopPlayback: voiceEngineMocks.stopPlayback,
    };
  }),
}));

function makeVoiceState(asrInstalled: boolean): voiceApi.VoiceStateView {
  return {
    available: true,
    modelsDir: "/tmp/voice-models",
    activeTtsLoaded: null,
    activeAsrLoaded: null,
    activeVadLoaded: null,
    settings: {
      ttsModelId: "kokoro-zh-en",
      asrModelId: "sense-voice-zh-en",
      vadModelId: "silero-vad",
      speakerId: 0,
      speed: 1,
      autoSpeakNotices: false,
    },
    models: [
      {
        id: "sense-voice-zh-en",
        kind: "asr",
        engine: "sense-voice",
        name: "SenseVoice",
        description: "Local ASR",
        sizeMb: 220,
        defaultSpeakerId: 0,
        speakers: [],
        status: asrInstalled ? "installed" : "not_installed",
        progress: asrInstalled ? 1 : 0,
        downloadedBytes: 0,
        totalBytes: 0,
        localDir: "/tmp/voice-models/asr",
      },
    ],
  };
}

describe("DesktopModeOrb (Liquid Glass morphing widget)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.mocked(voiceApi.fetchVoiceState).mockResolvedValue(makeVoiceState(false));
    voiceEngineMocks.start.mockResolvedValue(undefined);
    delete window.alphacodeDesktop;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.alphacodeDesktop;
  });

  it("morphs smoothly in place between command pill and resting orb via Escape and orb click", () => {
    const onClose = vi.fn();
    render(<DesktopModeOrb open onClose={onClose} />);

    const shell = screen.getByRole("dialog", { name: "桌面模式" });
    expect(shell.getAttribute("data-visual")).toBe("command");
    // Must not depend on async LazyMotion initial opacity: 0.
    expect(shell.style.opacity).not.toBe("0");

    const input = screen.getByPlaceholderText("输入要操控电脑桌面的指令…");
    fireEvent.keyDown(input, { key: "Escape" });

    const collapsedShell = screen.getByRole("region", { name: "桌面模式" });
    expect(collapsedShell.getAttribute("data-visual")).toBe("orb");
    expect(onClose).not.toHaveBeenCalled();

    // Clicking the living orb expands back into the single-row command pill.
    const orbButton = screen.getByRole("button", { name: "展开桌面模式" });
    fireEvent.click(orbButton);

    expect(screen.getByRole("dialog", { name: "桌面模式" }).getAttribute("data-visual")).toBe("command");
  });

  it("auto-collapses into the working shimmer pill after submit and unfurls reply drawer when done", async () => {
    let resolveTurn!: () => void;
    vi.mocked(desktopApi.streamDesktopTurn).mockImplementation(async (_input, _options, onEvent) => {
      onEvent({ type: "activity", text: "正在打开浏览器" });
      await new Promise<void>(resolve => { resolveTurn = resolve; });
      onEvent({ type: "done", text: "已完成桌面操作。" });
    });

    render(<DesktopModeOrb open onClose={vi.fn()} />);

    const input = screen.getByPlaceholderText("输入要操控电脑桌面的指令…");
    fireEvent.change(input, { target: { value: "帮我打开浏览器" } });
    const form = input.closest("form");
    expect(form).not.toBeNull();
    if (form) fireEvent.submit(form);

    // After ~420ms, the command pill auto-collapses to the compact working shimmer pill.
    await act(async () => {
      vi.advanceTimersByTime(450);
    });

    const workingShell = screen.getByRole("region", { name: "桌面模式" });
    expect(workingShell.getAttribute("data-visual")).toBe("working");
    expect(screen.getByText("正在打开浏览器")).toBeTruthy();
    expect(screen.getByRole("button", { name: "停止操作" })).toBeTruthy();

    // Completing the turn unfurls the reply drawer inside the same Liquid Glass shell.
    await act(async () => {
      resolveTurn();
      await Promise.resolve();
    });

    const replyShell = screen.getByRole("dialog", { name: "桌面模式" });
    expect(replyShell.getAttribute("data-visual")).toBe("reply");
    expect(screen.getByText("已完成桌面操作。")).toBeTruthy();
  });

  it("syncs Electron standalone focusability, widget toggle events, and return-to-main action", () => {
    const setWidgetFocusable = vi.fn();
    const setWidgetInteractive = vi.fn();
    const onClose = vi.fn();
    let emitWidgetEvent: ((event: DesktopWidgetEvent) => void) | undefined;

    window.alphacodeDesktop = {
      platform: "win32",
      setAppearance: vi.fn(),
      setWidgetFocusable,
      setWidgetInteractive,
      onWidgetEvent: listener => {
        emitWidgetEvent = listener;
        return () => { emitWidgetEvent = undefined; };
      },
    };

    render(<DesktopModeOrb open standalone onClose={onClose} />);

    // Expanded command pill requests focusability so the user can type immediately.
    expect(setWidgetFocusable).toHaveBeenLastCalledWith(true);

    // Host global shortcut toggle collapses into the non-focusable resting orb.
    act(() => {
      emitWidgetEvent?.("toggle");
    });
    expect(screen.getByRole("region", { name: "桌面模式" }).getAttribute("data-visual")).toBe("orb");
    expect(setWidgetFocusable).toHaveBeenLastCalledWith(false);

    // Hover micro-bar returns to the main AlphaCode window cleanly.
    const returnButton = screen.getByRole("button", { name: "回到主窗口" });
    fireEvent.click(returnButton);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(desktopApi.resetDesktopSession).toHaveBeenCalled();
  });

  it("auto-starts voice listening mode on open when local ASR is installed", async () => {
    vi.mocked(voiceApi.fetchVoiceState).mockResolvedValue(makeVoiceState(true));
    const setWidgetFocusable = vi.fn();
    window.alphacodeDesktop = {
      platform: "win32",
      setAppearance: vi.fn(),
      setWidgetFocusable,
      setWidgetInteractive: vi.fn(),
    };

    render(<DesktopModeOrb open standalone onClose={vi.fn()} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(AudioCallEngine).toHaveBeenCalledTimes(1);
    expect(voiceEngineMocks.start).toHaveBeenCalledTimes(1);
    const voiceShell = screen.getByRole("region", { name: "桌面模式" });
    expect(voiceShell.getAttribute("data-visual")).toBe("voice");
    expect(screen.getByText("语音监听中…")).toBeTruthy();
    expect(setWidgetFocusable).toHaveBeenLastCalledWith(false);

    // Stopping voice listening releases the engine and returns to the resting orb.
    fireEvent.click(screen.getByRole("button", { name: "关闭语音对话" }));
    expect(voiceEngineMocks.close).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("region", { name: "桌面模式" }).getAttribute("data-visual")).toBe("orb");
  });

  it("re-enters voice listening on Electron activate after deactivate without double-starting", async () => {
    vi.mocked(voiceApi.fetchVoiceState).mockResolvedValue(makeVoiceState(true));
    let emitWidgetEvent: ((event: DesktopWidgetEvent) => void) | undefined;
    window.alphacodeDesktop = {
      platform: "win32",
      setAppearance: vi.fn(),
      setWidgetFocusable: vi.fn(),
      setWidgetInteractive: vi.fn(),
      onWidgetEvent: listener => {
        emitWidgetEvent = listener;
        return () => { emitWidgetEvent = undefined; };
      },
    };

    render(<DesktopModeOrb open standalone onClose={vi.fn()} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(voiceEngineMocks.start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("region", { name: "桌面模式" }).getAttribute("data-visual")).toBe("voice");

    // Host sends initial activate right after widget load; must stay in voice mode without restarting.
    await act(async () => {
      emitWidgetEvent?.("activate");
      await Promise.resolve();
    });
    expect(voiceEngineMocks.start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("region", { name: "桌面模式" }).getAttribute("data-visual")).toBe("voice");

    // Exiting Desktop Mode sends deactivate and tears down the voice engine.
    act(() => {
      emitWidgetEvent?.("deactivate");
    });
    expect(voiceEngineMocks.close).toHaveBeenCalledTimes(1);

    // Re-entering Desktop Mode sends activate and starts voice listening again.
    await act(async () => {
      emitWidgetEvent?.("activate");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(voiceEngineMocks.start).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("region", { name: "桌面模式" }).getAttribute("data-visual")).toBe("voice");
  });

  it("aborts in-flight auto voice startup if Desktop Mode closes before readiness resolves", async () => {
    let resolveVoiceState!: (value: voiceApi.VoiceStateView) => void;
    vi.mocked(voiceApi.fetchVoiceState).mockImplementation(
      () => new Promise<voiceApi.VoiceStateView>(resolve => { resolveVoiceState = resolve; }),
    );

    const { rerender } = render(<DesktopModeOrb open onClose={vi.fn()} />);
    rerender(<DesktopModeOrb open={false} onClose={vi.fn()} />);

    await act(async () => {
      resolveVoiceState(makeVoiceState(true));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(AudioCallEngine).not.toHaveBeenCalled();
    expect(voiceEngineMocks.start).not.toHaveBeenCalled();
  });

  it("falls back silently to command pill when ASR is missing on auto-start, but alerts on manual click", async () => {
    vi.mocked(voiceApi.fetchVoiceState).mockResolvedValue(makeVoiceState(false));

    render(<DesktopModeOrb open onClose={vi.fn()} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("dialog", { name: "桌面模式" }).getAttribute("data-visual")).toBe("command");
    expect(screen.queryByRole("alert")).toBeNull();

    // Explicitly clicking the mic button reports why voice cannot start.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开启语音对话" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("exposes live phase attribute on the orb trigger across idle, voice, and working states", async () => {
    let resolveTurn!: () => void;
    vi.mocked(desktopApi.streamDesktopTurn).mockImplementation(async (_input, _options, onEvent) => {
      onEvent({ type: "activity", text: "正在整理窗口" });
      await new Promise<void>(resolve => { resolveTurn = resolve; });
      onEvent({ type: "done", text: "已完成。" });
    });

    render(<DesktopModeOrb open onClose={vi.fn()} />);

    const orbButton = screen.getByRole("button", { name: "收起为悬浮光球" });
    expect(orbButton.getAttribute("data-phase")).toBe("idle");

    const input = screen.getByPlaceholderText("输入要操控电脑桌面的指令…");
    fireEvent.change(input, { target: { value: "整理窗口" } });
    const form = input.closest("form");
    if (form) fireEvent.submit(form);

    expect(orbButton.getAttribute("data-phase")).toBe("working");

    await act(async () => {
      resolveTurn();
      await Promise.resolve();
    });

    expect(orbButton.getAttribute("data-phase")).toBe("idle");
  });
});

describe("LiquidOrbCanvas", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("falls back cleanly to the 2D silk renderer when WebGL is unavailable and cancels RAF on unmount", () => {
    const gradientStub = { addColorStop: vi.fn() };
    const ctx2dStub = {
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      clip: vi.fn(),
      fillRect: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      createRadialGradient: vi.fn(() => gradientStub),
      createLinearGradient: vi.fn(() => gradientStub),
      globalCompositeOperation: "source-over",
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
    };

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => {
      if (kind === "2d") return ctx2dStub as unknown as CanvasRenderingContext2D;
      return null;
    }) as HTMLCanvasElement["getContext"]);

    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const { unmount } = render(<LiquidOrbCanvas phase="working" size={38} />);
    expect(rafSpy).toHaveBeenCalledTimes(1);

    // Step one animation frame and confirm the 2D fallback paints with screen compositing.
    act(() => {
      rafCallbacks[0]?.(16);
    });
    expect(ctx2dStub.clearRect).toHaveBeenCalled();
    expect(ctx2dStub.createRadialGradient).toHaveBeenCalled();
    expect(ctx2dStub.stroke).toHaveBeenCalled();

    unmount();
    expect(cancelSpy).toHaveBeenCalled();
  });

  it("initializes WebGL Liquid Glass uniforms, renders frames, and disposes GPU resources on unmount", () => {
    const shaderStub = {};
    const programStub = {};
    const bufferStub = {};
    const uniformLocations: Record<string, object> = {};
    const glStub = {
      VERTEX_SHADER: 35633,
      FRAGMENT_SHADER: 35632,
      COMPILE_STATUS: 35713,
      LINK_STATUS: 35714,
      ARRAY_BUFFER: 34962,
      STATIC_DRAW: 35044,
      FLOAT: 5126,
      DEPTH_TEST: 2929,
      BLEND: 3042,
      TRIANGLES: 4,
      createShader: vi.fn(() => shaderStub),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => programStub),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      deleteProgram: vi.fn(),
      createBuffer: vi.fn(() => bufferStub),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      deleteBuffer: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      getUniformLocation: vi.fn((_prog: unknown, name: string) => {
        uniformLocations[name] = {};
        return uniformLocations[name];
      }),
      useProgram: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      disable: vi.fn(),
      clearColor: vi.fn(),
      isContextLost: vi.fn(() => false),
      viewport: vi.fn(),
      uniform1f: vi.fn(),
      drawArrays: vi.fn(),
    };

    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((kind: string) => {
      if (kind === "webgl") return glStub as unknown as WebGLRenderingContext;
      return null;
    }) as HTMLCanvasElement["getContext"]);

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(cb => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);

    const { unmount } = render(<LiquidOrbCanvas phase="listening" size={38} />);
    act(() => {
      rafCallbacks[0]?.(16);
    });

    expect(glStub.drawArrays).toHaveBeenCalledWith(glStub.TRIANGLES, 0, 3);
    expect(glStub.uniform1f).toHaveBeenCalledWith(uniformLocations.u_listen, 1);

    unmount();
    expect(cancelSpy).toHaveBeenCalled();
    expect(glStub.deleteBuffer).toHaveBeenCalledWith(bufferStub);
    expect(glStub.deleteProgram).toHaveBeenCalledWith(programStub);
  });
});
