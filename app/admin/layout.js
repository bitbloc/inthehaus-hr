"use client";

import React from "react";
import { AdminAuthProvider, useAdminAuth } from "./AdminAuthContext";
import AdminLoginForm from "./AdminLoginForm";

function Notice({ title, children, actions }) {
    return (
        <div className="brand-v2 min-h-screen flex items-center justify-center p-4">
            <div className="w-full max-w-md bg-cream border border-charcoal p-6 sm:p-8">
                <h1 className="font-head text-2xl text-charcoal">{title}</h1>
                <div className="mt-3 text-base text-charcoal leading-relaxed">{children}</div>
                <div className="mt-6 flex flex-col gap-2">{actions}</div>
            </div>
        </div>
    );
}

const primaryBtn = "w-full min-h-12 py-3 bg-charcoal text-cream border border-charcoal font-semibold text-base hover:bg-charcoal-2 transition-colors duration-150 cursor-pointer";
const quietBtn = "w-full min-h-12 py-3 bg-cream text-charcoal border border-rule font-semibold text-base hover:border-charcoal transition-colors duration-150 cursor-pointer";

function AdminAuthGuard({ children }) {
    const { user, loading, isAdmin, adminError, recheckAdmin, signOut } = useAdminAuth();

    const checking = (
        <div className="min-h-screen bg-cream flex flex-col items-center justify-center p-4">
            <div className="flex flex-col items-center gap-3">
                <p className="text-xs font-num font-semibold text-neutral">กำลังตรวจสิทธิ์…</p>
            </div>
        </div>
    );

    if (loading) return checking;

    if (!user) {
        return <AdminLoginForm />;
    }

    // Signed in, but the admin list could not be read: do not let anyone through.
    if (adminError) {
        return (
            <Notice
                title="ตรวจสิทธิ์ผู้ดูแลไม่สำเร็จ"
                actions={
                    <>
                        <button type="button" onClick={recheckAdmin} className={primaryBtn}>ลองอีกครั้ง</button>
                        <button type="button" onClick={signOut} className={quietBtn}>ออกจากระบบ</button>
                    </>
                }
            >
                <p>ระบบยังอ่านรายชื่อผู้ดูแลไม่ได้ จึงยังไม่เปิดหลังบ้านให้ ลองใหม่อีกครั้ง ถ้ายังไม่ได้ให้แจ้งเจ้าของร้าน</p>
                <p className="mt-2 text-xs font-num text-neutral break-words">{adminError}</p>
            </Notice>
        );
    }

    if (isAdmin === null) return checking;

    if (!isAdmin) {
        return (
            <Notice
                title="บัญชีนี้ไม่มีสิทธิ์เข้าหลังบ้าน"
                actions={<button type="button" onClick={signOut} className={primaryBtn}>ออกจากระบบ</button>}
            >
                <p className="break-words">{user.email || "บัญชีนี้"} ยังไม่อยู่ในรายชื่อผู้ดูแล ให้เจ้าของร้านเพิ่มชื่อก่อน แล้วเข้าสู่ระบบใหม่</p>
            </Notice>
        );
    }

    return children;
}

export default function AdminLayout({ children }) {
    return (
        <AdminAuthProvider>
            <AdminAuthGuard>
                {children}
            </AdminAuthGuard>
        </AdminAuthProvider>
    );
}
