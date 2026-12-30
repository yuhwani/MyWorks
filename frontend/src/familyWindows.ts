import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

const familyUpdateKey = "classrecording-family-update";

export function openFamilyWindow(path: string): boolean {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("popup", "1");
  const popup = window.open(url, "_blank", "popup,width=760,height=780,resizable=yes,scrollbars=yes");
  if (!popup) return false;
  popup.opener = null;
  return true;
}

export function notifyFamilyUpdate() {
  window.localStorage.setItem(familyUpdateKey, crypto.randomUUID());
}

export function useCompleteFamilyWindow(destination: string) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return () => {
    notifyFamilyUpdate();
    if (params.get("popup") === "1") {
      window.close();
      window.setTimeout(() => navigate(destination, { replace: true }), 120);
    } else {
      navigate(destination, { replace: true });
    }
  };
}

export function useFamilyUpdate(refresh: () => void) {
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === familyUpdateKey) refresh();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refresh]);
}
