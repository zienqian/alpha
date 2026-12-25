import { createContext, useContext, useMemo, type ReactNode } from "react";

export interface IntelligentUiHostContextValue {
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly busy?: boolean;
  readonly onSendMessage?: (text: string) => void | Promise<void>;
  readonly onPrefillMessage?: (text: string) => void;
}

const emptyHostContext: IntelligentUiHostContextValue = {};

export const IntelligentUiHostContext = createContext<IntelligentUiHostContextValue>(emptyHostContext);

export function IntelligentUiHostProvider({
  sessionId,
  messageId,
  busy,
  onSendMessage,
  onPrefillMessage,
  children,
}: IntelligentUiHostContextValue & { children: ReactNode }) {
  const parent = useContext(IntelligentUiHostContext);
  const value = useMemo<IntelligentUiHostContextValue>(() => ({
    sessionId: sessionId ?? parent.sessionId,
    messageId: messageId ?? parent.messageId,
    busy: busy ?? parent.busy,
    onSendMessage: onSendMessage ?? parent.onSendMessage,
    onPrefillMessage: onPrefillMessage ?? parent.onPrefillMessage,
  }), [sessionId, messageId, busy, onSendMessage, onPrefillMessage, parent]);

  return <IntelligentUiHostContext.Provider value={value}>{children}</IntelligentUiHostContext.Provider>;
}

export function useIntelligentUiHost(): IntelligentUiHostContextValue {
  return useContext(IntelligentUiHostContext);
}
