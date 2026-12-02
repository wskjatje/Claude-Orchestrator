import { createContext, useContext } from "react";

import type { ChatStateValue } from "@/contexts/chat-state-context";

export const ChatStateContext = createContext<ChatStateValue | null>(null);

export function useChatState(): ChatStateValue {
  const ctx = useContext(ChatStateContext);
  if (!ctx) throw new Error("useChatState must be used within ChatStateProvider");
  return ctx;
}
