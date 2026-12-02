import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, type AppStateStatus } from "react-native";
import {
  createPendingSignIn,
  isPendingSignInFresh,
  resendCooldownRemainingMs,
  restoredSignInForFlow,
  stepAfterResume,
  type PendingSignInFlow,
} from "@/lib/pending-signin";
import {
  clearStoredPendingSignIn,
  loadStoredPendingSignIn,
  saveStoredPendingSignIn,
} from "@/lib/pending-signin-storage";

const EXPIRED_MESSAGE = "That WhatsApp code expired. Request a new one.";

/**
 * Keeps the WhatsApp code step across remounts and process death.
 * AppState "active" refreshes the cooldown clock and only leaves the code
 * step when the 10-minute code window has ended.
 */
export function usePendingCodeStep(flow: PendingSignInFlow) {
  const [ready, setReady] = useState(false);
  const [step, setStep] = useState<"phone" | "code">("phone");
  const [phone, setPhone] = useState("");
  const [sentAt, setSentAt] = useState<number | null>(null);
  const [isExistingUser, setIsExistingUser] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [notice, setNotice] = useState<string | null>(null);
  const [resumeGeneration, setResumeGeneration] = useState(0);
  const [restored, setRestored] = useState(false);
  const stepRef = useRef(step);
  const sentAtRef = useRef(sentAt);
  const flowRef = useRef(flow);
  stepRef.current = step;
  sentAtRef.current = sentAt;
  flowRef.current = flow;

  const expire = useCallback(async () => {
    try {
      const pending = await loadStoredPendingSignIn();
      const match = restoredSignInForFlow(pending, flowRef.current);
      if (match) {
        setPhone(match.phone);
        setSentAt(match.sentAt);
        setIsExistingUser(match.isExistingUser);
        setStep("code");
        return;
      }
      if (!pending || pending.flow === flowRef.current) {
        await clearStoredPendingSignIn();
      }
    } catch (e) {
      console.warn("[pending-signin] clear failed", e);
    }
    setSentAt(null);
    setStep("phone");
    setNotice(EXPIRED_MESSAGE);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const pending = restoredSignInForFlow(await loadStoredPendingSignIn(), flowRef.current);
        if (cancelled || !pending) return;
        setPhone(pending.phone);
        setSentAt(pending.sentAt);
        setIsExistingUser(pending.isExistingUser);
        setStep("code");
        setRestored(true);
        setResumeGeneration((n) => n + 1);
      } catch (e) {
        console.warn("[pending-signin] restore failed", e);
      } finally {
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onChange = (state: AppStateStatus) => {
      if (state !== "active") return;
      const t = Date.now();
      setNow(t);
      if (stepRef.current !== "code") return;
      void (async () => {
        try {
          const pending = await loadStoredPendingSignIn(t);
          const next = stepAfterResume({
            current: "code",
            pending,
            flow: flowRef.current,
            inMemorySentAt: sentAtRef.current,
            now: t,
          });
          if (next === "code") {
            const match = restoredSignInForFlow(pending, flowRef.current);
            if (match) {
              setPhone(match.phone);
              setSentAt(match.sentAt);
              setIsExistingUser(match.isExistingUser);
            }
            setResumeGeneration((n) => n + 1);
            return;
          }
          setSentAt(null);
          setStep("phone");
          setNotice(EXPIRED_MESSAGE);
        } catch (e) {
          console.warn("[pending-signin] resume check failed", e);
        }
      })();
    };
    const sub = AppState.addEventListener("change", onChange);
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (step !== "code" || sentAt == null) return;
    const id = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (sentAtRef.current != null && !isPendingSignInFresh(sentAtRef.current, t)) {
        void expire();
      }
    }, 1000);
    return () => clearInterval(id);
  }, [step, sentAt, expire]);

  const markCodeSent = useCallback(
    async (rawPhone: string, existing: boolean) => {
      const sent = Date.now();
      const record = createPendingSignIn({
        phone: rawPhone,
        sentAt: sent,
        channel: "whatsapp",
        flow,
        isExistingUser: existing,
      });
      if (record) {
        try {
          await saveStoredPendingSignIn(record);
        } catch (e) {
          console.warn("[pending-signin] save failed", e);
        }
        setPhone(record.phone);
        setIsExistingUser(record.isExistingUser);
        setSentAt(record.sentAt);
      } else {
        setPhone(rawPhone.trim());
        setIsExistingUser(existing);
        setSentAt(sent);
      }
      setStep("code");
      setNow(sent);
      setNotice(null);
    },
    [flow],
  );

  const changeNumber = useCallback(async () => {
    try {
      await clearStoredPendingSignIn();
    } catch (e) {
      console.warn("[pending-signin] clear failed", e);
    }
    setSentAt(null);
    setStep("phone");
    setNotice(null);
  }, []);

  const clearAfterSuccess = useCallback(async () => {
    try {
      await clearStoredPendingSignIn();
    } catch (e) {
      console.warn("[pending-signin] clear failed", e);
    }
    setSentAt(null);
  }, []);

  const cooldownMs = sentAt == null ? 0 : resendCooldownRemainingMs(sentAt, now);

  return {
    ready,
    step,
    phone,
    setPhone,
    isExistingUser,
    notice,
    setNotice,
    resumeGeneration,
    cooldownMs,
    restored,
    markCodeSent,
    changeNumber,
    clearAfterSuccess,
  };
}
