import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";

interface SmartAccessContextValue {
  authenticated: boolean;
  loading: boolean;
  login: (password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const SmartAccessContext = createContext<SmartAccessContextValue | null>(null);

// No individual identity here — one shared password grants read-only
// access to the same Home/Shipments Dashboard data staff see (worker/
// routes/smartAccess.ts). Mirrors CustomerAuthContext's shape/pattern.
export function SmartAccessProvider({ children }: { children: ReactNode }) {
  const [authenticated, setAuthenticated] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get("/smart-access/me")
      .then(() => setAuthenticated(true))
      .catch(() => setAuthenticated(false))
      .finally(() => setLoading(false));
  }, []);

  async function login(password: string) {
    await api.post("/smart-access/login", { password });
    setAuthenticated(true);
  }

  async function logout() {
    await api.post("/smart-access/logout");
    setAuthenticated(false);
  }

  return <SmartAccessContext.Provider value={{ authenticated, loading, login, logout }}>{children}</SmartAccessContext.Provider>;
}

export function useSmartAccess(): SmartAccessContextValue {
  const ctx = useContext(SmartAccessContext);
  if (!ctx) throw new Error("useSmartAccess must be used within SmartAccessProvider");
  return ctx;
}
