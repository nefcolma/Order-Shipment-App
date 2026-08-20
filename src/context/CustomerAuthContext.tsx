import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";

export interface CurrentCustomer {
  id: string;
  name: string | null;
  email: string;
}

interface CustomerAuthContextValue {
  customer: CurrentCustomer | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, name: string, contractNumber?: string) => Promise<{ linkedOrderId: string | null }>;
  logout: () => Promise<void>;
}

const CustomerAuthContext = createContext<CustomerAuthContextValue | null>(null);

export function CustomerAuthProvider({ children }: { children: ReactNode }) {
  const [customer, setCustomer] = useState<CurrentCustomer | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get<CurrentCustomer>("/customer-auth/me")
      .then(setCustomer)
      .catch(() => setCustomer(null))
      .finally(() => setLoading(false));
  }, []);

  async function login(email: string, password: string) {
    const me = await api.post<CurrentCustomer>("/customer-auth/login", { email, password });
    setCustomer(me);
  }

  async function register(email: string, password: string, name: string, contractNumber?: string) {
    const res = await api.post<CurrentCustomer & { linkedOrderId: string | null }>("/customer-auth/register", {
      email,
      password,
      name,
      contract_number: contractNumber || undefined,
    });
    setCustomer({ id: res.id, name: res.name, email: res.email });
    return { linkedOrderId: res.linkedOrderId };
  }

  async function logout() {
    await api.post("/customer-auth/logout");
    setCustomer(null);
  }

  return <CustomerAuthContext.Provider value={{ customer, loading, login, register, logout }}>{children}</CustomerAuthContext.Provider>;
}

export function useCustomerAuth(): CustomerAuthContextValue {
  const ctx = useContext(CustomerAuthContext);
  if (!ctx) throw new Error("useCustomerAuth must be used within CustomerAuthProvider");
  return ctx;
}
