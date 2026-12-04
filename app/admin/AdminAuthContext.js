"use client";

import React, { createContext, useContext, useEffect, useState } from "react";
import { supabase } from "../../lib/supabaseClient";

const AdminAuthContext = createContext({
    user: null,
    session: null,
    loading: true,
    isAdmin: null,
    adminError: "",
    recheckAdmin: () => {},
    signOut: async () => {},
});

export function AdminAuthProvider({ children }) {
    const [user, setUser] = useState(null);
    const [session, setSession] = useState(null);
    const [loading, setLoading] = useState(true);
    // Result of the admin-list check, kept with the account and attempt it answers.
    const [adminCheck, setAdminCheck] = useState({ userId: null, attempt: 0, isAdmin: null, error: "" });
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        let isMounted = true;

        // 1. Get initial session
        supabase.auth.getSession().then(({ data: { session } }) => {
            if (isMounted) {
                setSession(session);
                setUser(session?.user ?? null);
                setLoading(false);
            }
        }).catch((err) => {
            console.error("[AdminAuth] getSession error:", err);
            if (isMounted) setLoading(false);
        });

        // 2. Listen to auth changes (sign in, sign out, token refresh)
        const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
            if (isMounted) {
                // Ask again after a sign-out, so signing back in never reuses an old answer.
                if (event === "SIGNED_OUT") setAttempt((n) => n + 1);
                setSession(session);
                setUser(session?.user ?? null);
                setLoading(false);
            }
        });

        return () => {
            isMounted = false;
            subscription?.unsubscribe();
        };
    }, []);

    // 3. Being signed in is not enough: the account must be on the admin list
    //    (public.admin_users, asked through the is_admin() database function).
    //    The answer is stored with the account it belongs to, so a stale answer
    //    for a previous account is never shown.
    const userId = user?.id ?? null;

    useEffect(() => {
        if (!userId) return;
        let cancelled = false;
        const finish = (isAdmin, error) => {
            if (!cancelled) setAdminCheck({ userId, attempt, isAdmin, error });
        };
        supabase.rpc("is_admin").then(
            ({ data, error }) => {
                if (error) finish(null, error.message || "ตรวจสิทธิ์ไม่สำเร็จ");
                else finish(data === true, "");
            },
            (err) => finish(null, err?.message || "ตรวจสิทธิ์ไม่สำเร็จ"),
        );
        return () => {
            cancelled = true;
        };
    }, [userId, attempt]);

    const current = userId && adminCheck.userId === userId && adminCheck.attempt === attempt ? adminCheck : null;
    const isAdmin = current ? current.isAdmin : null; // null = still checking, or the check failed
    const adminError = current ? current.error : "";
    const recheckAdmin = () => setAttempt((n) => n + 1);

    const signOut = async () => {
        try {
            await supabase.auth.signOut();
        } catch (err) {
            console.error("[AdminAuth] signOut error:", err);
        } finally {
            setUser(null);
            setSession(null);
            // Clear any legacy sessionStorage if present
            if (typeof window !== "undefined") {
                try {
                    sessionStorage.removeItem("adminAuth");
                } catch {
                    // ignore storage restriction
                }
            }
        }
    };

    return (
        <AdminAuthContext.Provider value={{ user, session, loading, isAdmin, adminError, recheckAdmin, signOut }}>
            {children}
        </AdminAuthContext.Provider>
    );
}

export function useAdminAuth() {
    const context = useContext(AdminAuthContext);
    if (!context) {
        throw new Error("useAdminAuth must be used within an AdminAuthProvider");
    }
    return context;
}

