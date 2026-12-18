import { useRef, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { Keyboard, X } from "lucide-react";
import { useTranslation } from "@/i18n/react";
import { Button } from "@/components/ui/button";
import { commandSurfaceMotion, exitTransition, surfaceTransition } from "@/lib/motion";
import { formatShortcutKeys, isMacPlatform } from "@/lib/keyboard";

interface ShortcutEntry {
  id: string;
  label: string;
  keys: readonly string[];
  secondaryKeys?: readonly string[];
}

interface ShortcutGroup {
  id: string;
  title: string;
  items: readonly ShortcutEntry[];
}

function KeycapGroup({ keys, mac }: { keys: readonly string[]; mac: boolean }) {
  const formatted = formatShortcutKeys(keys, mac);
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {formatted.map((keycap, index) => (
        <kbd
          key={`${keycap}-${index}`}
          className="inline-flex min-w-6 h-6 items-center justify-center rounded-md border border-border bg-muted px-1.5 font-sans text-[11px] font-medium leading-none text-foreground/90 tabular-nums"
        >
          {keycap}
        </kbd>
      ))}
    </span>
  );
}

function ShortcutRow({ entry, mac, orLabel }: { entry: ShortcutEntry; mac: boolean; orLabel: string }) {
  return (
    <li className="flex items-center justify-between gap-4 py-1.5 text-[13px] leading-5">
      <span className="min-w-0 text-foreground">{entry.label}</span>
      <span className="flex shrink-0 items-center gap-1.5">
        <KeycapGroup keys={entry.keys} mac={mac} />
        {entry.secondaryKeys ? (
          <>
            <span className="text-[11px] text-muted-foreground">{orLabel}</span>
            <KeycapGroup keys={entry.secondaryKeys} mac={mac} />
          </>
        ) : null}
      </span>
    </li>
  );
}

function ShortcutSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="text-[11px] font-medium tracking-[0.04em] text-muted-foreground uppercase">{title}</h3>
      <ul className="divide-y divide-border/50 rounded-xl border border-border/70 bg-background/50 px-3 py-0.5">
        {children}
      </ul>
    </section>
  );
}

export function KeyboardShortcutsDialog({
  open,
  onOpenChange,
  onCloseFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseFocus?: () => void;
}) {
  const { t } = useTranslation();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const mac = isMacPlatform();
  const orLabel = t("workspace:shortcuts.or");

  const groups: ShortcutGroup[] = [
    {
      id: "workspace",
      title: t("workspace:shortcuts.groupWorkspace"),
      items: [
        { id: "palette", label: t("workspace:shortcuts.commandPalette"), keys: ["Mod", "K"] },
        { id: "new-chat", label: t("workspace:shortcuts.newChat"), keys: ["Mod", "Shift", "N"] },
        { id: "sidebar", label: t("workspace:shortcuts.toggleSidebar"), keys: ["Mod", "B"] },
        { id: "diff", label: t("workspace:shortcuts.toggleDiff"), keys: ["Mod", "Shift", "D"] },
        { id: "settings", label: t("workspace:shortcuts.openSettings"), keys: ["Mod", ","] },
        { id: "cheatsheet", label: t("workspace:shortcuts.openShortcuts"), keys: ["Mod", "/"], secondaryKeys: ["?"] },
      ],
    },
    {
      id: "composer",
      title: t("workspace:shortcuts.groupComposer"),
      items: [
        { id: "send", label: t("workspace:shortcuts.sendMessage"), keys: ["Enter"] },
        { id: "newline", label: t("workspace:shortcuts.newLine"), keys: ["Shift", "Enter"] },
        { id: "slash", label: t("workspace:shortcuts.slashCommands"), keys: ["/"] },
        { id: "mention", label: t("workspace:shortcuts.mentionFiles"), keys: ["@"] },
        { id: "close", label: t("workspace:shortcuts.dismissOverlay"), keys: ["Esc"] },
      ],
    },
    {
      id: "palette-actions",
      title: t("workspace:shortcuts.groupPalette"),
      items: [
        { id: "palette-new", label: t("workspace:shortcuts.paletteNewChat"), keys: ["Mod", "N"] },
        { id: "palette-open", label: t("workspace:shortcuts.paletteOpenFolder"), keys: ["Mod", "O"] },
        { id: "palette-nav", label: t("workspace:shortcuts.paletteNavigate"), keys: ["Up", "Down"] },
        { id: "palette-select", label: t("workspace:shortcuts.paletteSelect"), keys: ["Enter"] },
      ],
    },
  ];

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <AnimatePresence>
        {open && (
          <Dialog.Portal forceMount>
            <Dialog.Overlay asChild forceMount>
              <m.div
                data-slot="dialog-overlay"
                className="fixed inset-0 z-50 bg-black/20 dark:bg-black/50"
                initial={false}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, transition: exitTransition }}
                transition={surfaceTransition}
              />
            </Dialog.Overlay>
            <Dialog.Content
              asChild
              forceMount
              aria-describedby="keyboard-shortcuts-description"
              onOpenAutoFocus={event => {
                event.preventDefault();
                closeButtonRef.current?.focus();
              }}
              onCloseAutoFocus={event => {
                if (!onCloseFocus) return;
                event.preventDefault();
                onCloseFocus();
              }}
              className="fixed top-[max(1rem,10dvh)] left-1/2 z-50 w-[calc(100%-2rem)] max-w-[560px] -translate-x-1/2 outline-none sm:top-[14dvh]"
            >
              <m.div
                {...commandSurfaceMotion}
                className="flex max-h-[min(78dvh,640px)] flex-col overflow-hidden rounded-2xl border border-border bg-popover text-popover-foreground shadow-(--shadow-overlay)"
              >
                <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border/70 px-5 py-4">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-muted-foreground">
                      <Keyboard className="size-4" aria-hidden="true" />
                    </span>
                    <div className="min-w-0">
                      <Dialog.Title className="text-[15px] font-semibold tracking-[-0.015em] text-foreground">
                        {t("workspace:shortcuts.title")}
                      </Dialog.Title>
                      <Dialog.Description id="keyboard-shortcuts-description" className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        {t("workspace:shortcuts.description")}
                      </Dialog.Description>
                    </div>
                  </div>
                  <Dialog.Close asChild>
                    <Button
                      ref={closeButtonRef}
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("workspace:closeDialog")}
                      className="shrink-0 text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <X aria-hidden="true" />
                    </Button>
                  </Dialog.Close>
                </div>

                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4">
                  {groups.map(group => (
                    <ShortcutSection key={group.id} title={group.title}>
                      {group.items.map(entry => (
                        <ShortcutRow key={entry.id} entry={entry} mac={mac} orLabel={orLabel} />
                      ))}
                    </ShortcutSection>
                  ))}
                </div>
              </m.div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </AnimatePresence>
    </Dialog.Root>
  );
}
