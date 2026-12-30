// Count one visible page mount, including client-side navigation. No form data.
export function watchRegistrationView(sent: { current: boolean }) {
  const preferences = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (sent.current || preferences.globalPrivacyControl || navigator.doNotTrack === "1") return;
  const record = () => {
    if (sent.current || document.visibilityState !== "visible") return;
    sent.current = true;
    document.removeEventListener("visibilitychange", record);
    void fetch("/registration-view.txt", {
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      mode: "same-origin",
      keepalive: true,
    }).catch(() => undefined);
  };
  document.addEventListener("visibilitychange", record);
  record();
  return () => document.removeEventListener("visibilitychange", record);
}
