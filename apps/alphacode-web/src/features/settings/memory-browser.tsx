import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, FileText, LoaderCircle, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useTranslation } from "@/i18n/react";
import { cn } from "@/lib/utils";
import {
  deleteMemoryFile,
  listMemoryFiles,
  memoryFilesQueryKey,
  readMemoryFile,
  saveMemoryFile,
  type MemoryFileSummary,
} from "./memory-api";

const EMPTY_MEMORY_FILES: readonly MemoryFileSummary[] = [];

export function MemoryBrowser({ memoryDir }: { memoryDir?: string }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [draftState, setDraftState] = useState<{ path: string; base: string; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedFlag, setSavedFlag] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const filesQuery = useQuery({
    queryKey: memoryFilesQueryKey,
    queryFn: ({ signal }) => listMemoryFiles(signal),
    enabled: open,
    retry: false,
  });

  const fileQuery = useQuery({
    queryKey: [...memoryFilesQueryKey, selectedPath],
    queryFn: ({ signal }) => {
      if (!selectedPath) throw new Error("NO_PATH");
      return readMemoryFile(selectedPath, signal);
    },
    enabled: open && Boolean(selectedPath),
    retry: false,
  });

  const files = filesQuery.data?.files ?? EMPTY_MEMORY_FILES;
  const filteredFiles = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return files;
    return files.filter(file =>
      file.relativePath.toLowerCase().includes(needle)
      || file.preview.toLowerCase().includes(needle),
    );
  }, [files, filter]);

  const original = fileQuery.data?.content ?? "";
  const draft =
    draftState && draftState.path === selectedPath && draftState.base === original
      ? draftState.value
      : original;
  const dirty = Boolean(selectedPath && fileQuery.data) && draft !== original;

  function selectFile(path: string) {
    setSelectedPath(path);
    setDraftState(null);
    setConfirmDelete(false);
    setErrorMessage(null);
  }

  async function handleSave() {
    if (!selectedPath || saving || !dirty) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      const updated = await saveMemoryFile(selectedPath, draft);
      client.setQueryData([...memoryFilesQueryKey, selectedPath], updated);
      setDraftState(null);
      setSavedFlag(true);
      window.setTimeout(() => setSavedFlag(false), 1800);
      await client.invalidateQueries({ queryKey: memoryFilesQueryKey });
    } catch {
      setErrorMessage(t("settings:memory.fileSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!selectedPath || saving) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      await deleteMemoryFile(selectedPath);
      setSelectedPath(null);
      setDraftState(null);
      setConfirmDelete(false);
      await client.invalidateQueries({ queryKey: memoryFilesQueryKey });
    } catch {
      setErrorMessage(t("settings:memory.fileSaveFailed"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="pt-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(previous => !previous)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        {open
          ? <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
          : <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />}
        <span>{open ? t("settings:memory.filesHide") : t("settings:memory.filesOpen")}</span>
        {filesQuery.data && (
          <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
            {files.length}
          </span>
        )}
      </button>

      {open && (
        <div className="mt-2.5 overflow-hidden rounded-xl border border-border/80 bg-background/85 dark:bg-card/60">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-separator/80 px-3 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-foreground">{t("settings:memory.filesTitle")}</p>
              {(filesQuery.data?.memoryDir || memoryDir) && (
                <p className="truncate font-mono text-[10.5px] text-muted-foreground" title={filesQuery.data?.memoryDir || memoryDir}>
                  {filesQuery.data?.memoryDir || memoryDir}
                </p>
              )}
            </div>
            <div className="relative w-44 max-w-full">
              <Search className="pointer-events-none absolute top-1/2 start-2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                type="search"
                value={filter}
                onChange={event => setFilter(event.target.value)}
                aria-label={t("settings:memory.filesSearch")}
                placeholder={t("settings:memory.filesSearch")}
                className="h-7 rounded-lg ps-7 text-xs [&::-webkit-search-cancel-button]:appearance-none"
              />
            </div>
          </div>

          {filesQuery.isPending ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              <span>{t("common:loading")}</span>
            </div>
          ) : filesQuery.isError ? (
            <p role="alert" className="px-3 py-4 text-xs text-status-danger">
              {t("settings:memory.fileLoadFailed")}
            </p>
          ) : filteredFiles.length === 0 ? (
            <p className="px-3 py-5 text-center text-xs text-muted-foreground">
              {t("settings:memory.filesEmpty")}
            </p>
          ) : (
            <div className="grid grid-cols-1 divide-y divide-separator/80 sm:grid-cols-[200px_1fr] sm:divide-x sm:divide-y-0">
              <ul className="max-h-64 divide-y divide-separator/50 overflow-y-auto p-1.5">
                {filteredFiles.map(file => {
                  const active = selectedPath === file.relativePath;
                  return (
                    <li key={file.relativePath}>
                      <button
                        type="button"
                        onClick={() => selectFile(file.relativePath)}
                        className={cn(
                          "flex w-full flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left transition-colors",
                          active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                        )}
                      >
                        <span className="flex items-center gap-1.5 text-xs font-medium">
                          <FileText className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                          <span className="truncate font-mono text-[11px]">{file.relativePath}</span>
                        </span>
                        {file.preview && (
                          <span className="line-clamp-1 ps-4.5 text-[10.5px] text-muted-foreground">
                            {file.preview}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>

              <div className="flex min-h-52 flex-col p-3">
                {!selectedPath ? (
                  <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
                    {(() => {
                      const first = filteredFiles[0];
                      if (!first) return null;
                      return (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-7 rounded-lg text-xs"
                          onClick={() => selectFile(first.relativePath)}
                        >
                          {first.relativePath}
                        </Button>
                      );
                    })()}
                  </div>
                ) : fileQuery.isPending ? (
                  <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                    <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
                    <span>{t("common:loading")}</span>
                  </div>
                ) : (
                  <>
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[11px] font-medium text-foreground">
                        {selectedPath}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {confirmDelete ? (
                          <>
                            <Button
                              type="button"
                              size="xs"
                              variant="destructive"
                              disabled={saving}
                              onClick={() => void handleDelete()}
                              className="h-6 rounded-md px-2 text-[11px]"
                            >
                              {t("settings:memory.fileDeleteConfirm")}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={saving}
                              onClick={() => setConfirmDelete(false)}
                              className="h-6 rounded-md px-2 text-[11px]"
                            >
                              {t("settings:providers.cancel")}
                            </Button>
                          </>
                        ) : (
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={saving}
                            aria-label={t("settings:memory.fileDelete")}
                            onClick={() => setConfirmDelete(true)}
                            className="size-6 text-muted-foreground hover:text-status-danger"
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    </div>

                    <textarea
                      value={draft}
                      onChange={event => {
                        if (selectedPath) {
                          setDraftState({ path: selectedPath, base: original, value: event.target.value });
                        }
                      }}
                      rows={8}
                      aria-label={selectedPath}
                      className="min-h-36 w-full flex-1 resize-y rounded-lg border border-border bg-surface-sunken/50 p-2.5 font-mono text-xs leading-relaxed text-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:outline-none"
                    />

                    {errorMessage && (
                      <p role="alert" className="mt-1.5 text-xs text-status-danger">{errorMessage}</p>
                    )}

                    <div className="mt-2 flex items-center justify-end gap-1.5">
                      {savedFlag && (
                        <span className="me-auto inline-flex items-center gap-1 text-xs text-status-success">
                          <Check className="size-3.5" aria-hidden="true" />
                          {t("settings:memory.fileSaved")}
                        </span>
                      )}
                      {dirty && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={saving}
                          onClick={() => setDraftState(null)}
                          className="h-7 rounded-lg px-2.5 text-xs"
                        >
                          {t("settings:memory.fileDiscard")}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        disabled={!dirty || saving}
                        onClick={() => void handleSave()}
                        className="h-7 rounded-lg px-3 text-xs"
                      >
                        {t("settings:memory.fileSave")}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
