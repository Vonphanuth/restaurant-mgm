import { createContext, useContext } from 'react';

export interface User {
  userId: number;
  username: string;
  name: string;
  staffId: number | null;
  customerId: number | null;
  roles: string[];
  perms: string[];
}
export interface Session {
  user: User | null;
  restaurant: string;
  idleMinutes: number;
  rate: number;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}
export const SessionContext = createContext<Session | null>(null);
export function useSession() {
  const s = useContext(SessionContext)!;
  return { ...s, can: (perm: string) => s.user?.perms.includes(perm) ?? false };
}

export interface Approval {
  username: string;
  pin: string;
}
export interface FeedbackApi {
  toast: (message: string, kind?: 'ok' | 'error') => void;
  /** Run an action, show the error if it fails, and report whether it worked. */
  run: (action: () => Promise<unknown>, success?: string) => Promise<boolean>;
  /** Ask for a reason and a manager PIN, then run the action. The dialog stays open until it succeeds or is cancelled. */
  approve: (title: string, action: (reason: string, approval: Approval) => Promise<unknown>, success?: string, needReason?: boolean) => void;
  confirm: (title: string, message: string, yes: string) => Promise<boolean>;
}
export const FeedbackContext = createContext<FeedbackApi | null>(null);
export const useFeedback = () => useContext(FeedbackContext)!;
