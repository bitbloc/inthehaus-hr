"use client";
/* What happened to a punch that did NOT end in the confirmation sheet (Brand v2, text only).
 *   saving    : a retry is on its way to the server
 *   checking  : the answer was lost; the page is asking the database whether it was saved
 *   not_saved : the database has no such record. Safe to try again.
 *   rejected  : the server refused it (too far from the shop, account pending, ...)
 *   unknown   : the database could not be reached, so nobody knows yet. Do not punch again.
 * The staff must never be left guessing, and never told "saved" unless a row was read back. */

import { motion } from "framer-motion";

const ACTION_TH = { check_in: "เข้างาน", check_out: "ออกงาน" };

export default function PunchOutcomeDialog({ outcome, busy, onRetry, onRecheck, onClose }) {
  if (!outcome) return null;
  const { kind, intendedAction, message } = outcome;
  const actionTh = ACTION_TH[intendedAction] || "ลงเวลา";

  const view = {
    saving: {
      tag: "SAVING",
      head: "กำลังบันทึกเข้าระบบ",
      tone: "bg-charcoal",
      body: `กำลังบันทึก${actionTh}อีกครั้ง อย่าเพิ่งปิดหน้านี้ จนกว่าจะขึ้นว่าบันทึกแล้ว`,
    },
    checking: {
      tag: "CHECKING",
      head: "กำลังตรวจกับระบบ",
      tone: "bg-charcoal",
      body: `สัญญาณขาดระหว่างบันทึก กำลังดูว่าบันทึก${actionTh}เข้าระบบแล้วหรือยัง อย่าเพิ่งปิดหน้านี้`,
    },
    not_saved: {
      tag: "NOT SAVED",
      head: "ยังไม่ได้บันทึก",
      tone: "bg-error",
      body: `ตรวจกับระบบแล้ว ยังไม่มีบันทึก${actionTh}ของคุณ กดลองอีกครั้งได้เลย ไม่ต้องถ่ายรูปใหม่`,
    },
    rejected: {
      tag: "NOT SAVED",
      head: "ยังไม่ได้บันทึก",
      tone: "bg-error",
      body: message || "ระบบไม่รับการลงเวลาครั้งนี้",
    },
    unknown: {
      tag: "NOT CONFIRMED",
      head: "ยังยืนยันไม่ได้",
      tone: "bg-error",
      body: `ติดต่อระบบไม่ได้ จึงยังไม่รู้ว่าบันทึก${actionTh}เข้าแล้วหรือยัง อย่าเพิ่งกดลงเวลาซ้ำ ให้เช็กสัญญาณเน็ตแล้วกดตรวจอีกครั้ง`,
    },
  }[kind];
  if (!view) return null;

  const primary = "w-full min-h-14 bg-charcoal hover:bg-charcoal-2 text-cream text-lg font-semibold disabled:opacity-50 transition-colors duration-150";
  const quiet = "w-full min-h-12 bg-cream hover:bg-paper-2 text-charcoal text-base font-semibold border border-charcoal disabled:opacity-50 transition-colors duration-150";

  return (
    <div className="brand-v2 !bg-transparent fixed inset-0 z-[60] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-charcoal/50" />
      <motion.div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="punch-outcome-head"
        aria-describedby="punch-outcome-body"
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.16, ease: "easeOut" }}
        className="w-full max-w-sm bg-cream border border-charcoal relative z-10"
      >
        <div className={`${view.tone} text-cream px-4 py-4`}>
          <p className="font-num text-xs tracking-[0.14em] opacity-80">{view.tag}</p>
          <h3 id="punch-outcome-head" className="font-head text-2xl mt-1">{view.head}</h3>
        </div>

        <div className="px-4 py-4">
          <p id="punch-outcome-body" className="text-base text-charcoal leading-relaxed">{view.body}</p>
          {kind !== "rejected" && message && (
            <p className="mt-2 text-sm text-neutral break-words">สาเหตุ: {message}</p>
          )}
        </div>

        {kind !== "checking" && kind !== "saving" && (
          <div className="px-4 pb-4 flex flex-col gap-2">
            {kind === "not_saved" && (
              <button type="button" onClick={onRetry} disabled={busy} className={primary}>
                {busy ? "กำลังบันทึก…" : `บันทึก${actionTh}อีกครั้ง`}
              </button>
            )}
            {kind === "unknown" && (
              <button type="button" onClick={onRecheck} disabled={busy} className={primary}>
                {busy ? "กำลังตรวจ…" : "ตรวจอีกครั้ง"}
              </button>
            )}
            <button type="button" onClick={onClose} disabled={busy} className={kind === "rejected" ? primary : quiet}>
              {kind === "rejected" ? "รับทราบ" : "ปิด"}
            </button>
          </div>
        )}
      </motion.div>
    </div>
  );
}
